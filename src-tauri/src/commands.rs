use crate::db::Database;
use crate::domain::{
    Error, Game, GameEdit, LaunchConfiguration, MToolLaunchPreview, RegistrationSelection,
    RelocateGame, ResetReport, Settings, ToolCheck,
};
use crate::game_icons;
use crate::importer::{self, ImportStore, PlanView, Selection};
use crate::jobs::{JobPage, TaskManager};
use crate::{jobs, launcher, paths, scanner};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

struct AppState {
    save_watch: Arc<Mutex<Option<crate::save_watch::Session>>>,
    #[cfg(windows)]
    _data_guard: crate::data_directory::InstanceGuard,
    db: Arc<Mutex<Database>>,
    tasks: Arc<TaskManager>,
    activity: Arc<Mutex<usize>>,
    imports: Arc<ImportStore>,
    data: std::path::PathBuf,
    deletion_plans: Arc<Mutex<std::collections::HashMap<String, crate::deletion::DeletePlan>>>,
    duplicate_plans:
        Arc<Mutex<std::collections::HashMap<String, crate::import_duplicate::DuplicatePlan>>>,
    appdata_plans:
        Arc<Mutex<std::collections::HashMap<String, crate::maintenance::RenpyAppdataPlan>>>,
    relocation_plans:
        Arc<Mutex<std::collections::HashMap<String, crate::library_relocation::Plan>>>,
    running: Arc<crate::runtime::RunningGames>,
    external_saves: Arc<crate::save_editor::ExternalSaves>,
}
type CommandResult<T> = std::result::Result<T, String>;

#[tauri::command]
async fn preview_library_relocation(
    state: State<'_, AppState>,
    old_root: String,
    new_root: String,
    on_progress: tauri::ipc::Channel<crate::library_relocation::Progress>,
) -> CommandResult<crate::library_relocation::Preview> {
    let db = state.db.clone();
    let plans = state.relocation_plans.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (games, settings, revision) = {
            let database = db.lock().map_err(|_| "数据库锁不可用")?;
            let revision = database.relocation_revision().map_err(|e| e.to_string())?;
            let games = database.games().map_err(|e| e.to_string())?;
            let settings = database.settings().map_err(|e| e.to_string())?;
            if database.relocation_revision().map_err(|e| e.to_string())? != revision {
                return Err("数据库已变化，请重新预览迁移".into());
            }
            (games, settings, revision)
        };
        let token = uuid::Uuid::new_v4().to_string();
        let plan = crate::library_relocation::preview_with_progress(
            games,
            settings,
            revision,
            &old_root,
            &new_root,
            &token,
            |progress| {
                let _ = on_progress.send(progress);
            },
        )
        .map_err(|e| e.to_string())?;
        if db
            .lock()
            .map_err(|_| "数据库锁不可用")?
            .relocation_revision()
            .map_err(|e| e.to_string())?
            != revision
        {
            return Err("数据库已变化，请重新预览迁移".into());
        }
        let view = plan.view.clone();
        let mut stored = plans.lock().map_err(|_| "迁移预览不可用")?;
        stored.clear();
        stored.insert(token, plan);
        Ok(view)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn apply_library_relocation(
    state: State<'_, AppState>,
    token: String,
) -> CommandResult<crate::library_relocation::Report> {
    let db = state.db.clone();
    let plans = state.relocation_plans.clone();
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let imports = state.imports.clone();
    let running = state.running.clone();
    let data = state.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        crate::library_relocation::ensure_idle(*count, tasks.active(), imports.has_pending_files())
            .map_err(|e| e.to_string())?;
        let plan = plans
            .lock()
            .map_err(|_| "迁移预览不可用")?
            .remove(&token)
            .ok_or("迁移预览已失效，请重新预览")?;
        crate::library_relocation::ensure_migratable(&plan).map_err(|e| e.to_string())?;
        let eligible = plan.view.items.iter().filter(|item| item.reason.is_none());
        let ids: std::collections::HashSet<_> =
            eligible.clone().map(|item| item.id.as_str()).collect();
        let paths = eligible
            .flat_map(|item| {
                [
                    Some(std::path::PathBuf::from(&item.old_path)),
                    item.new_path.as_ref().map(std::path::PathBuf::from),
                ]
            })
            .flatten()
            .collect::<Vec<_>>();
        crate::maintenance::check_rename_paths(
            &data,
            &paths.iter().map(|p| p.as_path()).collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        for game in plan
            .games
            .iter()
            .filter(|game| ids.contains(game.id.as_str()))
        {
            running
                .ensure_tracked_idle(game)
                .map_err(|e| e.to_string())?;
        }
        crate::runtime::ensure_processes_idle(&paths).map_err(|e| e.to_string())?;
        crate::library_relocation::revalidate(&plan).map_err(|e| e.to_string())?;
        let mut database = db.lock().map_err(|_| "数据库锁不可用")?;
        let report = database
            .commit_library_relocation(&plan)
            .map_err(|e| e.to_string())?;
        for item in plan.view.items.iter().filter(|item| item.reason.is_none()) {
            tasks.update_registration(&item.old_path, None);
            if let Some(path) = &item.new_path {
                tasks.update_registration(path, Some(item.id.clone()));
            }
        }
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct RenpyAppdataPreview {
    token: Option<String>,
    path: Option<String>,
    reason: Option<String>,
}

#[tauri::command]
async fn preview_renpy_appdata(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<RenpyAppdataPreview> {
    let db = state.db.clone();
    let data = state.data.clone();
    let plans = state.appdata_plans.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database.game(&id).map_err(|e| e.to_string())?;
        let games = database.games().map_err(|e| e.to_string())?;
        let settings = database.settings().map_err(|e| e.to_string())?;
        drop(database);
        let result = std::env::var_os("APPDATA")
            .ok_or_else(|| Error::Validation("无法定位 APPDATA 目录".into()))
            .and_then(|appdata| {
                crate::maintenance::preview_renpy_appdata(
                    &game,
                    &games,
                    &settings,
                    &data,
                    Path::new(&appdata),
                )
            });
        let mut stored = plans.lock().map_err(|_| "存档清理预览不可用")?;
        stored.retain(|_, plan| plan.game_id != id);
        match result {
            Ok(plan) => {
                let token = uuid::Uuid::new_v4().to_string();
                let path = plan.path.clone();
                if stored.len() >= 32 {
                    stored.clear();
                }
                stored.insert(token.clone(), plan);
                Ok(RenpyAppdataPreview {
                    token: Some(token),
                    path: Some(path),
                    reason: None,
                })
            }
            Err(error) => Ok(RenpyAppdataPreview {
                token: None,
                path: None,
                reason: Some(error.to_string()),
            }),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn recycle_renpy_appdata(
    state: State<'_, AppState>,
    id: String,
    token: String,
) -> CommandResult<()> {
    let db = state.db.clone();
    let data = state.data.clone();
    let plans = state.appdata_plans.clone();
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let imports = state.imports.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Same gate as deletion/import/launch and save WritePermit; held until recycling finishes.
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        crate::maintenance::ensure_appdata_cleanup_idle(
            *count,
            tasks.active(),
            imports.has_pending_files(),
        )
        .map_err(|e| e.to_string())?;
        let plan = plans
            .lock()
            .map_err(|_| "存档清理预览不可用")?
            .remove(&token)
            .ok_or("存档清理预览已失效，请重新打开确认框")?;
        if plan.game_id != id {
            return Err("清理预览与游戏不一致".into());
        }
        let database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database.game(&id).map_err(|e| e.to_string())?;
        let appdata = std::env::var_os("APPDATA").ok_or("无法定位 APPDATA 目录")?;
        let current = crate::maintenance::preview_renpy_appdata(
            &game,
            &database.games().map_err(|e| e.to_string())?,
            &database.settings().map_err(|e| e.to_string())?,
            &data,
            Path::new(&appdata),
        )
        .map_err(|e| e.to_string())?;
        crate::maintenance::recycle_renpy_appdata(&plan, &current, crate::deletion::recycle)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn open_data_directory(state: State<'_, AppState>) -> CommandResult<()> {
    if !cfg!(windows) {
        return Err("打开文件夹仅支持 Windows".into());
    }
    std::process::Command::new("explorer.exe")
        .arg(&state.data)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("无法打开数据目录：{error}"))
}
fn with_db<T>(
    state: &AppState,
    action: impl FnOnce(&mut Database) -> crate::domain::Result<T>,
) -> CommandResult<T> {
    let mut db = state.db.lock().map_err(|_| "数据库锁不可用".to_string())?;
    action(&mut db).map_err(|e| e.to_string())
}
#[tauri::command]
fn list_games(state: State<'_, AppState>) -> CommandResult<Vec<Game>> {
    with_db(&state, |db| db.games())
}
#[tauri::command]
async fn game_icon(
    state: State<'_, AppState>,
    id: String,
    default_only: bool,
) -> CommandResult<Option<game_icons::Icon>> {
    let data = state.data.clone();
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let game = db
            .lock()
            .map_err(|_| "数据库锁不可用")?
            .game(&id)
            .map_err(|e| e.to_string())?;
        Ok(game_icons::read(&data, &game, default_only))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn choose_game_icon(app: tauri::AppHandle) -> CommandResult<Option<game_icons::Icon>> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .set_title("选择游戏图标")
            .add_filter("游戏图标", &["png", "jpg", "jpeg", "bmp", "ico"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        game_icons::choose(&path)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_game_icon(
    state: State<'_, AppState>,
    id: String,
    url: Option<String>,
) -> CommandResult<()> {
    let state = state.inner();
    with_library_edit(state, |db| {
        db.game(&id)?;
        game_icons::save(&state.data, &id, url.as_deref())
    })
}

// Organization writes share the existing activity gate with file jobs and launch requests.
fn with_library_edit<T>(
    state: &AppState,
    action: impl FnOnce(&mut Database) -> crate::domain::Result<T>,
) -> CommandResult<T> {
    let gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    state
        .imports
        .ensure_recovery_clear()
        .map_err(|e| e.to_string())?;
    if *gate > 0 || state.tasks.active() || state.imports.has_pending_files() {
        return Err("请先结束当前任务或处理未完成的文件操作".into());
    }
    with_db(state, action)
}
#[tauri::command]
fn library_tags(state: State<'_, AppState>) -> CommandResult<Vec<crate::domain::LibraryTag>> {
    with_db(&state, |db| db.library_tags())
}
#[tauri::command]
fn set_game_favorite(
    state: State<'_, AppState>,
    id: String,
    favorite: bool,
) -> CommandResult<Game> {
    with_library_edit(&state, |db| db.set_favorite(&id, favorite))
}
#[tauri::command]
fn edit_game_tags(
    state: State<'_, AppState>,
    ids: Vec<String>,
    add: Vec<crate::domain::LibraryTag>,
    remove: Vec<String>,
) -> CommandResult<Vec<Game>> {
    with_library_edit(&state, |db| db.edit_game_tags(&ids, &add, &remove))
}
#[tauri::command]
fn set_game_favorites(
    state: State<'_, AppState>,
    ids: Vec<String>,
    favorite: bool,
) -> CommandResult<Vec<Game>> {
    with_library_edit(&state, |db| db.set_favorites(&ids, favorite))
}
#[tauri::command]
fn set_game_play_statuses(
    state: State<'_, AppState>,
    ids: Vec<String>,
    status: crate::domain::PlayStatus,
) -> CommandResult<Vec<Game>> {
    with_library_edit(&state, |db| db.set_play_statuses(&ids, status))
}
#[tauri::command]
fn rename_library_tag(state: State<'_, AppState>, id: String, name: String) -> CommandResult<()> {
    with_library_edit(&state, |db| db.rename_library_tag(&id, &name))
}
#[tauri::command]
fn delete_library_tag(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    with_library_edit(&state, |db| db.delete_library_tag(&id))
}
#[tauri::command]
async fn choose_import_sources(app: tauri::AppHandle) -> CommandResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择文件夹：单个游戏或包含多个游戏的文件夹，可多选")
            .blocking_pick_folders()
            .unwrap_or_default()
            .into_iter()
            .map(|f| {
                f.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn discover_import_sources(
    sources: Vec<String>,
) -> CommandResult<crate::import_sources::Discovery> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::import_sources::discover(&sources).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviousImportAnalysis {
    scan_id: String,
    sources: Vec<String>,
}

#[tauri::command]
fn start_import_analysis(
    state: State<'_, AppState>,
    mut sources: Vec<String>,
    previous: Option<PreviousImportAnalysis>,
) -> CommandResult<String> {
    if state.imports.has_pending_files() {
        return Err("请先在导入页继续或撤回未完成的文件操作".into());
    }
    let gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if *gate > 0 {
        return Err("请先结束启动请求".into());
    }
    if sources.is_empty()
        || sources
            .len()
            .saturating_add(previous.as_ref().map_or(0, |p| p.sources.len()))
            > 5000
    {
        return Err("请选择 1–5000 个游戏目录".into());
    }
    let settings = with_db(&state, |db| db.settings())?;
    let previous =
        previous.map(|previous| (state.tasks.get(&previous.scan_id).ok(), previous.sources));
    let job = state
        .tasks
        .begin_with_keywords(
            "import_analysis",
            String::new(),
            &settings.custom_tag_keywords,
        )
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if let Some((previous, retained)) = previous {
                job.retain_candidates(importer::reuse_analysis(
                    &mut sources,
                    previous.as_deref(),
                    retained,
                ));
            }
            importer::analyze(&job, &sources, settings.scan_workers)
        }));
        job.finish(match result {
            Ok(r) => r.map(|_| vec![]).map_err(|e| e.to_string()),
            Err(_) => Err("导入分析异常退出".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
async fn import_matches(
    state: State<'_, AppState>,
    scan_id: String,
) -> CommandResult<std::collections::HashMap<String, Vec<importer::Match>>> {
    let scan = state.tasks.get(&scan_id).map_err(|e| e.to_string())?;
    let (games, memories) = with_db(&state, |db| Ok((db.games()?, db.import_memories(None)?)))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut matching = importer::MatchIndex::build(&games, &memories, scan.keywords());
        scan.candidates()
            .into_iter()
            .map(|c| {
                (
                    c.install_path.clone(),
                    matching.matches(&c, &|| scan.stop()),
                )
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}
#[tauri::command]
fn import_memories(
    state: State<'_, AppState>,
    game_id: String,
) -> CommandResult<Vec<importer::ImportMemory>> {
    with_db(&state, |db| db.import_memories(Some(&game_id)))
}
#[tauri::command]
fn forget_import_memory(
    state: State<'_, AppState>,
    game_id: String,
    memory_id: String,
) -> CommandResult<()> {
    with_library_edit(&state, |db| db.forget_import_memory(&game_id, &memory_id))
}
#[tauri::command]
async fn import_plans(state: State<'_, AppState>) -> CommandResult<Vec<PlanView>> {
    let latest_updates = with_db(&state, |db| db.latest_update_operations())?;
    let imports = state.imports.clone();
    tauri::async_runtime::spawn_blocking(move || imports.history_views(&latest_updates))
        .await
        .map_err(|error| error.to_string())
}
#[tauri::command]
fn import_recovery_issues(state: State<'_, AppState>) -> Vec<crate::importer::RecoveryIssue> {
    state.imports.recovery_issues().to_vec()
}
#[tauri::command]
async fn preview_import_duplicate(
    state: State<'_, AppState>,
    scan_id: String,
    source: String,
    existing_id: String,
    version: String,
) -> CommandResult<crate::import_duplicate::DuplicatePlan> {
    let scan = state.tasks.get(&scan_id).map_err(|e| e.to_string())?;
    if scan.kind != "import_analysis" || scan.is_active() {
        return Err("请先结束导入分析".into());
    }
    let candidate = scan.candidate(&source).ok_or("来源不属于当前分析结果")?;
    if candidate.import_source_id.is_none() {
        return Err("请重新分析此导入目录".into());
    }
    let (game, games, settings) = with_db(&state, |db| {
        Ok((db.game(&existing_id)?, db.games()?, db.settings()?))
    })?;
    let data = state.data.clone();
    let plans = state.duplicate_plans.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let token = uuid::Uuid::new_v4().to_string();
        let plan = crate::import_duplicate::preview(
            &candidate, &game, &version, &games, &settings, &data, &token,
        )
        .map_err(|e| e.to_string())?;
        let mut stored = plans.lock().map_err(|_| "删除预览不可用")?;
        if stored.len() >= 32 {
            stored.clear();
        }
        stored.insert(token, plan.clone());
        Ok(plan)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn recycle_import_duplicate(state: State<'_, AppState>, token: String) -> CommandResult<()> {
    let plans = state.duplicate_plans.clone();
    let data = state.data.clone();
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let imports = state.imports.clone();
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        if *count > 0 || tasks.active() || imports.has_pending_files() {
            return Err("请先结束当前任务、启动请求或未完成的导入文件操作".into());
        }
        let plan = plans
            .lock()
            .map_err(|_| "删除预览不可用")?
            .remove(&token)
            .ok_or("删除预览已失效，请重新打开确认框")?;
        let database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database
            .game(&plan.existing_id)
            .map_err(|e| e.to_string())?;
        let games = database.games().map_err(|e| e.to_string())?;
        let settings = database.settings().map_err(|e| e.to_string())?;
        crate::import_duplicate::apply(
            &plan,
            &game,
            &games,
            &settings,
            &data,
            crate::deletion::recycle,
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn open_import_records(state: State<'_, AppState>) -> CommandResult<()> {
    if !cfg!(windows) {
        return Err("打开文件夹仅支持 Windows".into());
    }
    std::process::Command::new("explorer.exe")
        .arg(state.data.join("imports"))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
fn start_import_plan(
    state: State<'_, AppState>,
    scan_id: String,
    selections: Vec<Selection>,
) -> CommandResult<String> {
    if state.imports.has_pending_files() {
        return Err("请先在导入页继续或撤回未完成的文件操作".into());
    }
    let gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if *gate > 0 {
        return Err("请先结束启动请求".into());
    }
    if selections.is_empty() || selections.len() > 5000 {
        return Err("请选择 1–5000 项".into());
    }
    let scan = state.tasks.get(&scan_id).map_err(|e| e.to_string())?;
    if scan.kind != "import_analysis" || scan.is_active() {
        return Err("请先结束导入分析".into());
    }
    let candidates = selections
        .iter()
        .map(|s| {
            let candidate = scan.candidate(&s.source).ok_or("来源不属于当前分析结果")?;
            if candidate.import_source_id.is_none() {
                return Err("导入来源未完成分析，请重新添加目录".into());
            }
            Ok(candidate)
        })
        .collect::<CommandResult<Vec<_>>>()?;
    let (settings, games, memories) = with_db(&state, |db| {
        Ok((db.settings()?, db.games()?, db.import_memories(None)?))
    })?;
    if settings.game_root.is_empty() {
        return Err("请先设置游戏库目录".into());
    }
    let job = state
        .tasks
        .begin("import_plan", settings.game_root.clone())
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    let imports = state.imports.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            imports.prepare_with_memories(&job, settings, candidates, selections, &games, &memories)
        }));
        job.finish(match result {
            Ok(r) => r.map(|_| vec![]).map_err(|e| e.to_string()),
            Err(_) => Err("计划生成异常退出".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn start_import_apply(
    state: State<'_, AppState>,
    plan_id: String,
    withdraw: bool,
) -> CommandResult<String> {
    let gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if *gate > 0 {
        return Err("请先结束启动请求".into());
    }
    let plan = state.imports.get(&plan_id).map_err(|e| e.to_string())?;
    let cleanup_retry = !withdraw
        && plan.status == "completed"
        && plan.items.iter().any(importer::Item::cleanup_pending);
    if matches!(plan.status.as_str(), "completed" | "withdrawn") && !cleanup_retry {
        return Err("该计划已经结束".into());
    }
    let item_count = plan.items.len();
    let job = state
        .tasks
        .begin(
            if withdraw {
                "import_withdraw"
            } else {
                "import_apply"
            },
            plan.root.clone(),
        )
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    job.stage("检查游戏运行状态", item_count);
    let imports = state.imports.clone();
    let database = state.db.clone();
    let running = state.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            for game_id in plan.affected_update_games() {
                let game = database.lock().unwrap().game(game_id)?;
                running.ensure_tracked_idle(&game)?;
            }
            if withdraw {
                imports.withdraw(&plan_id, &job, &database).map(|_| vec![])
            } else {
                imports.apply(&plan_id, &job, &database, |game| {
                    running.ensure_tracked_idle(game)
                })
            }
        }));
        job.finish(match result {
            Ok(r) => r.map_err(|e| e.to_string()),
            Err(_) => Err("导入意外中断；可在导入页面继续或撤回未完成项".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn version_history(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<Vec<importer::VersionHistory>> {
    with_db(&state, |db| db.version_history(&id))
}
#[tauri::command]
fn start_version_rollback(
    state: State<'_, AppState>,
    plan_id: String,
    index: usize,
) -> CommandResult<String> {
    let gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if *gate > 0 {
        return Err("请先结束启动请求".into());
    }
    let plan = state.imports.get(&plan_id).map_err(|e| e.to_string())?;
    let item = plan.items.get(index).ok_or("更新项不存在")?;
    let game_id = item
        .selection
        .existing_id
        .clone()
        .ok_or("这不是已有游戏的更新")?;
    let job = state
        .tasks
        .begin("import_rollback", plan.root)
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    job.stage("检查回退状态", 1);
    let imports = state.imports.clone();
    let database = state.db.clone();
    let running = state.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let game = database.lock().unwrap().game(&game_id)?;
            running.ensure_tracked_idle(&game)?;
            imports.rollback(&plan_id, index, &job, &database)
        }));
        job.finish(match result {
            Ok(result) => result.map_err(|e| e.to_string()),
            Err(_) => Err("版本回退中断，请在导入页继续未完成项".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn discard_import_plan(state: State<'_, AppState>, plan_id: String) -> CommandResult<()> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if state.tasks.active() {
        return Err("请先结束任务".into());
    }
    state
        .imports
        .discard_preview(&plan_id)
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn games_by_ids(state: State<'_, AppState>, ids: Vec<String>) -> CommandResult<Vec<Game>> {
    with_db(&state, |db| db.games_by_ids(&ids))
}

#[tauri::command]
async fn sync_scan_metadata(
    state: State<'_, AppState>,
    scan_id: String,
) -> CommandResult<Vec<Game>> {
    let db = state.db.clone();
    let tasks = state.tasks.clone();
    let activity = state.activity.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        if *count > 0 || tasks.active() {
            return Err("请先结束当前任务或启动请求".into());
        }
        let job = tasks.get(&scan_id).map_err(|e| e.to_string())?;
        if job.kind != "scan" || job.page(0).status != "completed" {
            return Err("仅使用完整扫描同步游戏资料".into());
        }
        let changed = db
            .lock()
            .map_err(|_| "数据库锁不可用")?
            .sync_scan_metadata(&job.candidates())
            .map_err(|e| e.to_string())?;
        // Defaults can change after the scan. Recheck only those records in the same task.
        for game in &changed {
            job.publish_path_check(crate::maintenance::check_game(game));
        }
        Ok(changed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn preview_mtool_launch(
    state: State<'_, AppState>,
    id: String,
    executable: Option<String>,
    loader: Option<String>,
    working_directory: String,
    mtool_strategy: Option<crate::domain::MToolStrategy>,
    engine: Option<String>,
) -> CommandResult<MToolLaunchPreview> {
    let (mut game, settings) = with_db(&state, |db| Ok((db.game(&id)?, db.settings()?)))?;
    if let Some(engine) = engine {
        game.engine = engine;
    }
    if let Some(strategy) = mtool_strategy {
        game.mtool_strategy = strategy;
    }
    game.main_executable = executable.clone();
    game.mtool_target_exe = executable;
    game.mtool_loader = loader;
    game.working_directory = working_directory;
    tauri::async_runtime::spawn_blocking(move || {
        launcher::preview_mtool(&game, &settings).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn start_library_check(
    state: State<'_, AppState>,
    ids: Option<Vec<String>>,
) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let games = with_db(&state, |db| match ids {
        Some(ids) => db.games_by_ids(&ids),
        None => db.games(),
    })?;
    let job = state
        .tasks
        .begin("paths", String::new())
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            jobs::run_path_check(&job, &games)
        }));
        job.finish(match result {
            Ok(result) => result.map(|_| vec![]).map_err(|e| e.to_string()),
            Err(_) => Err("目录检查异常退出".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn start_duplicate_check(state: State<'_, AppState>) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let (games, keywords) = with_db(&state, |db| {
        Ok((db.games()?, db.settings()?.custom_tag_keywords))
    })?;
    let job = state
        .tasks
        .begin_with_keywords("duplicates", String::new(), &keywords)
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::library_duplicates::run(&job, &games)
        }));
        job.finish(match result {
            Ok(result) => result.map(|_| vec![]).map_err(|e| e.to_string()),
            Err(_) => Err("重复检查异常退出，请重新检查".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn duplicate_results(
    state: State<'_, AppState>,
    job_id: String,
) -> CommandResult<Vec<crate::library_duplicates::DuplicatePair>> {
    state
        .tasks
        .get(&job_id)
        .and_then(|job| job.duplicate_pairs())
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn duplicate_game_references(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> CommandResult<Vec<crate::library_duplicates::GameReference>> {
    if ids.len() > 200 {
        return Err("一次最多读取 200 个游戏目录的参考信息".into());
    }
    let games = with_db(&state, |db| db.games_by_ids(&ids))?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::library_duplicates::game_references(&games))
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
fn duplicate_reviews(
    state: State<'_, AppState>,
) -> CommandResult<Vec<crate::library_duplicates::DuplicateReview>> {
    with_db(&state, |db| db.duplicate_reviews())
}
#[tauri::command]
fn set_duplicate_review(
    state: State<'_, AppState>,
    left_id: String,
    right_id: String,
    status: String,
) -> CommandResult<()> {
    with_db(&state, |db| {
        db.set_duplicate_review(&left_id, &right_id, &status)
    })
}
#[tauri::command]
fn remove_game(state: State<'_, AppState>, id: String, confirmation: String) -> CommandResult<()> {
    if confirmation != id {
        return Err("请先确认移除这条游戏记录".into());
    }
    let count = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if *count > 0 || state.tasks.active() {
        return Err("请先结束当前任务或启动请求".into());
    }
    if state.imports.has_pending_files() {
        return Err("请先在导入页继续或撤回未完成的文件操作".into());
    }
    let removed = with_db(&state, |db| {
        let game = db.game(&id)?;
        crate::maintenance::check_rename_paths(&state.data, &[Path::new(&game.install_path)])?;
        db.remove_game(&id)
    })?;
    game_icons::forget(&state.data, &id);
    state.tasks.update_registration(&removed.install_path, None);
    Ok(())
}
#[tauri::command]
async fn preview_game_delete(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<crate::deletion::DeletePlan> {
    let (game, games, settings) = with_db(&state, |db| {
        Ok((db.game(&id)?, db.games()?, db.settings()?))
    })?;
    let data = state.data.clone();
    let plans = state.deletion_plans.clone();
    let running = state.running.clone();
    let imports = state.imports.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let token = uuid::Uuid::new_v4().to_string();
        let mut plan =
            crate::deletion::preview_library_delete(&game, &games, &settings, &data, &token);
        if let Err(error) = imports.include_recovery_deletion(&id, &mut plan) {
            plan.blockers.push(error.to_string());
        }
        if let Err(error) = running.ensure_tracked_idle(&game) {
            plan.blockers.push(error.to_string());
        }
        let mut stored = plans.lock().map_err(|_| "删除计划不可用")?;
        if stored.len() >= 32 {
            stored.clear();
        }
        stored.insert(token, plan.clone());
        Ok(plan)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn delete_game_files(
    state: State<'_, AppState>,
    id: String,
    token: String,
) -> CommandResult<crate::deletion::DeleteReport> {
    let plans = state.deletion_plans.clone();
    let data = state.data.clone();
    let activity = state.activity.clone();
    let imports = state.imports.clone();
    let tasks = state.tasks.clone();
    let db = state.db.clone();
    let running = state.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Hold the same gate used by settings, imports, relocation and launches.
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        if *count > 0 || tasks.active() || imports.has_pending_files() {
            return Err("请先结束当前任务、启动请求或未完成的导入文件操作".into());
        }
        let plan = plans
            .lock()
            .map_err(|_| "删除计划不可用")?
            .remove(&token)
            .ok_or("删除预览已失效，请重新打开确认框")?;
        if plan.id != id {
            return Err("删除计划与游戏不一致".into());
        }
        let mut database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database.game(&id).map_err(|e| e.to_string())?;
        let games = database.games().map_err(|e| e.to_string())?;
        let settings = database.settings().map_err(|e| e.to_string())?;
        let mut current =
            crate::deletion::preview_library_delete(&game, &games, &settings, &data, &token);
        imports
            .include_recovery_deletion(&id, &mut current)
            .map_err(|e| e.to_string())?;
        if current != plan {
            return Err("目录或存档配置已变化，请重新检查删除预览".into());
        }
        running
            .ensure_tracked_idle(&game)
            .map_err(|e| e.to_string())?;
        let mut report = crate::deletion::apply_files(&plan, crate::deletion::recycle);
        if report.error.is_none() {
            match database.remove_game(&id) {
                Ok(_) => {
                    tasks.update_registration(&game.install_path, None);
                    game_icons::forget(&data, &id);
                    report.removed = true;
                }
                Err(e) => report.error = Some(format!("文件已送入回收站，但库记录移除失败：{e}")),
            }
        }
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn preview_relocation(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> CommandResult<RelocateGame> {
    let game = with_db(&state, |db| db.game(&id))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::maintenance::relocation_plan(&game, Path::new(&path)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn relocate_game(state: State<'_, AppState>, change: RelocateGame) -> CommandResult<Game> {
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let db = state.db.clone();
    let imports = state.imports.clone();
    let running = state.running.clone();
    let data = state.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        if *count > 0 || tasks.active() || imports.has_pending_files() {
            return Err("请先结束当前任务或启动请求".into());
        }
        let mut database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database.game(&change.id).map_err(|e| e.to_string())?;
        crate::maintenance::check_rename_paths(
            &data,
            &[
                Path::new(&game.install_path),
                Path::new(&change.install_path),
            ],
        )
        .map_err(|e| e.to_string())?;
        running.ensure_idle(&game).map_err(|e| e.to_string())?;
        crate::runtime::ensure_paths_idle(&[std::path::PathBuf::from(&change.install_path)])
            .map_err(|e| e.to_string())?;
        let saved = database
            .relocate_game(change.clone())
            .map_err(|e| e.to_string())?;
        tasks.update_registration(&change.expected_install_path, None);
        tasks.update_registration(&saved.install_path, Some(saved.id.clone()));
        Ok(saved)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn rename_game_directory(
    state: State<'_, AppState>,
    id: String,
    expected_install_path: String,
    name: String,
) -> CommandResult<Game> {
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let db = state.db.clone();
    let imports = state.imports.clone();
    let running = state.running.clone();
    let data = state.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        imports.ensure_recovery_clear().map_err(|e| e.to_string())?;
        if *count > 0 || tasks.active() || imports.has_pending_files() {
            return Err("请先结束当前任务或恢复未完成的文件操作".into());
        }
        let mut database = db.lock().map_err(|_| "数据库锁不可用")?;
        crate::maintenance::check_rename_paths(&data, &[]).map_err(|e| e.to_string())?;
        let game = database.game(&id).map_err(|e| e.to_string())?;
        running
            .ensure_tracked_idle(&game)
            .map_err(|e| e.to_string())?;
        let saved = crate::maintenance::rename_game(
            &mut database,
            &data,
            &id,
            &expected_install_path,
            &name,
        )
        .map_err(|e| e.to_string())?;
        tasks.update_registration(&expected_install_path, None);
        tasks.update_registration(&saved.install_path, Some(saved.id.clone()));
        Ok(saved)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn rename_recovery_status(state: State<'_, AppState>) -> Option<String> {
    crate::maintenance::rename_recovery_message(&state.data)
}

#[tauri::command]
async fn retry_directory_rename(state: State<'_, AppState>) -> CommandResult<Option<Game>> {
    let activity = state.activity.clone();
    let db = state.db.clone();
    let data = state.data.clone();
    let tasks = state.tasks.clone();
    let imports = state.imports.clone();
    let running = state.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        crate::runtime::ensure_request_idle(*count, tasks.active()).map_err(|e| e.to_string())?;
        let Some(id) =
            crate::maintenance::pending_rename_game_id(&data).map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        let mut database = db.lock().map_err(|_| "数据库锁不可用")?;
        let game = database.game(&id).map_err(|e| e.to_string())?;
        if imports.blocks_game(&game) {
            return Err("请先恢复该游戏未完成的导入文件操作".into());
        }
        running
            .ensure_tracked_idle(&game)
            .map_err(|e| e.to_string())?;
        let saved =
            crate::maintenance::recover_rename(&mut database, &data).map_err(|e| e.to_string())?;
        if let Some(saved) = &saved {
            tasks.update_registration(&game.install_path, None);
            tasks.update_registration(&saved.install_path, Some(id));
        }
        Ok(saved)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn check_mtool(state: State<'_, AppState>) -> CommandResult<Vec<ToolCheck>> {
    let settings = with_db(&state, |db| db.settings())?;
    tauri::async_runtime::spawn_blocking(move || crate::maintenance::check_mtool(&settings))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn run_mtool(state: State<'_, AppState>) -> CommandResult<()> {
    let (settings, permit) = {
        let mut count = state.activity.lock().map_err(|_| "操作锁不可用")?;
        crate::runtime::ensure_request_idle(*count, state.tasks.active())
            .map_err(|e| e.to_string())?;
        let settings = with_db(&state, |db| db.settings())?;
        *count += 1;
        (settings, LaunchPermit(state.activity.clone()))
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        crate::maintenance::launch_mtool(&settings).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> CommandResult<Settings> {
    with_db(&state, |db| db.settings())
}
#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: Settings) -> CommandResult<Settings> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if state.tasks.active() {
        return Err("扫描或登记过程中请先取消任务，再更改设置".into());
    }
    if state.imports.has_pending_files() {
        return Err("请先恢复导入任务，再更改相关目录设置".into());
    }
    with_db(&state, |db| db.save_settings(settings))
}
#[tauri::command]
fn start_scan(state: State<'_, AppState>) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let (settings, games) = with_db(&state, |db| Ok((db.settings()?, db.games()?)))?;
    let workers = settings.scan_workers;
    if settings.game_root.is_empty() {
        return Err("请先配置 Game Root".into());
    }
    let job = state
        .tasks
        .begin_with_keywords("scan", settings.game_root, &settings.custom_tag_keywords)
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            jobs::run_scan(&job, workers, &games)
        }));
        job.finish(match result {
            Ok(result) => result.map(|_| vec![]).map_err(|e| e.to_string()),
            Err(_) => Err("扫描任务异常退出".into()),
        });
    });
    Ok(id)
}
#[tauri::command]
fn job_page(state: State<'_, AppState>, id: String, cursor: usize) -> CommandResult<JobPage> {
    Ok(state
        .tasks
        .get(&id)
        .map_err(|e| e.to_string())?
        .page(cursor))
}
#[tauri::command]
fn cancel_job(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    state
        .tasks
        .get(&id)
        .map_err(|e| e.to_string())?
        .request_cancel();
    Ok(())
}
#[tauri::command]
fn skip_game(state: State<'_, AppState>, id: String, path: String) -> CommandResult<()> {
    state
        .tasks
        .get(&id)
        .map_err(|e| e.to_string())?
        .skip(&path)
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn start_registration(
    state: State<'_, AppState>,
    scan_id: String,
    selections: Vec<RegistrationSelection>,
) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    if selections.is_empty() || selections.len() > 5000 {
        return Err("请选择 1–5000 个候选".into());
    }
    crate::maintenance::check_rename_paths(
        &state.data,
        &selections
            .iter()
            .map(|selection| Path::new(&selection.install_path))
            .collect::<Vec<_>>(),
    )
    .map_err(|e| e.to_string())?;
    let scan = state.tasks.get(&scan_id).map_err(|e| e.to_string())?;
    if scan.kind != "scan" || scan.is_active() {
        return Err("请先完成或取消扫描，再加入库".into());
    }
    let root = with_db(&state, |db| Ok(db.settings()?.game_root))?;
    if root != scan.root {
        return Err("Game Root 已改变，请重新扫描当前目录".into());
    }
    let mut seen = std::collections::HashSet::new();
    let candidates = selections
        .iter()
        .map(|s| {
            if !seen.insert(s.install_path.clone()) {
                return Err("选择中有重复目录".to_string());
            }
            let c = scan.candidate(&s.install_path).ok_or("扫描候选已过期")?;
            if c.status != "ready" && s.executable.is_none() {
                return Err("未完整分析的游戏请先手工选择启动文件".into());
            }
            Ok(c)
        })
        .collect::<CommandResult<Vec<_>>>()?;
    let job = state
        .tasks
        .begin("register", root.clone())
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
            || -> crate::domain::Result<Vec<String>> {
                let root = dunce::canonicalize(&root)?;
                job.stage("验证所选游戏", selections.len());
                let mut entries = vec![];
                for (candidate, selection) in candidates.into_iter().zip(selections) {
                    if job.stop() {
                        return Err(Error::Validation("登记已取消".into()));
                    }
                    job.progress(&candidate.install_path, Path::new(&candidate.install_path));
                    let entry = crate::registration::prepare(&root, candidate, selection)?;
                    job.completed_one(&entry.candidate.install_path);
                    entries.push(entry);
                }
                job.stage("写入游戏库", entries.len());
                let ids = db
                    .lock()
                    .map_err(|_| Error::Validation("数据库锁不可用".into()))?
                    .register_entries(&entries, &|| job.stop(), &|_, path| {
                        job.completed_one(path)
                    })?;
                for (entry, id) in entries.into_iter().zip(&ids) {
                    let mut candidate = entry.candidate;
                    candidate.registered_id = Some(id.clone());
                    scan.publish(candidate);
                }
                Ok(ids)
            },
        ));
        job.finish(match result {
            Ok(result) => result.map_err(|e| e.to_string()),
            Err(_) => Err("登记任务异常退出".into()),
        });
    });
    Ok(id)
}
fn with_game_edit<T>(
    state: &AppState,
    id: &str,
    write: impl FnOnce(&mut Database) -> crate::domain::Result<T>,
) -> CommandResult<T> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let game = with_db(state, |db| db.game(id))?;
    crate::maintenance::check_rename_paths(&state.data, &[Path::new(&game.install_path)])
        .map_err(|e| e.to_string())?;
    if state.tasks.active() || state.imports.blocks_game(&game) {
        return Err("请先完成或恢复当前文件操作，再修改游戏资料".into());
    }
    with_db(state, write)
}
#[tauri::command]
fn save_game(
    state: State<'_, AppState>,
    edit: GameEdit,
    baseline: Option<Game>,
) -> CommandResult<Game> {
    with_game_edit(&state, &edit.id.clone(), |db| {
        db.save_detail(edit, baseline)
    })
}
#[tauri::command]
fn start_game_analysis(state: State<'_, AppState>, id: String) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let (game, manual) = with_db(&state, |db| Ok((db.game(&id)?, db.manual_launch(&id)?)))?;
    let job = state
        .tasks
        .begin("analysis", game.install_path.clone())
        .map_err(|e| e.to_string())?;
    let task_id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        job.stage("分析启动文件与存档位置", 1);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            scanner::analyze_game_controlled(&game, &|| job.stop(), &|current| {
                job.progress(&game.install_path, current)
            })
        }));
        job.finish(match result {
            Ok(Ok(mut candidate)) if !job.stop() => {
                candidate.review_launch = game.should_review_launch(manual)
                    && game.game_executable().is_some_and(|file| {
                        paths::launch_file(Path::new(&game.install_path), file).is_ok()
                    });
                candidate.registered_id = Some(game.id);
                job.publish(candidate);
                job.completed_one(&game.install_path);
                Ok(vec![])
            }
            Ok(Ok(_)) => Err("分析已取消，原有结果保留".into()),
            Ok(Err(error)) => Err(error.to_string()),
            Err(_) => Err("分析任务异常退出".into()),
        });
    });
    Ok(task_id)
}
#[tauri::command]
fn start_deep_analysis(
    state: State<'_, AppState>,
    scan_id: String,
    path: String,
) -> CommandResult<String> {
    let _gate = state.activity.lock().map_err(|_| "操作锁不可用")?;
    let previous = state.tasks.get(&scan_id).map_err(|e| e.to_string())?;
    if previous.kind != "scan" || previous.is_active() {
        return Err("请先完成或取消扫描".into());
    }
    let candidate = previous.candidate(&path).ok_or("候选已过期")?;
    // Reuse the same snapshot and task ID so unrelated preview choices survive.
    let tasks = state.tasks.clone();
    let job = tasks
        .begin("analysis", previous.root.clone())
        .map_err(|e| e.to_string())?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        job.stage("单独深度分析", 1);
        let result =
            scanner::analyze_controlled(Path::new(&path), true, &|| job.stop(), &|current| {
                job.progress(&path, current)
            });
        match result {
            Ok(mut updated) => {
                job.completed_one(&path);
                if job.stop() {
                    job.finish(Err("分析已取消".into()));
                } else {
                    updated.registered_id = candidate.registered_id;
                    previous.publish(updated);
                    job.finish(Ok(vec![]));
                }
            }
            Err(e) => job.finish(Err(e.to_string())),
        }
    });
    Ok(id)
}
struct LaunchPermit(Arc<Mutex<usize>>);
impl Drop for LaunchPermit {
    fn drop(&mut self) {
        if let Ok(mut count) = self.0.lock() {
            *count = count.saturating_sub(1);
        }
    }
}
#[tauri::command]
async fn play_game(
    state: State<'_, AppState>,
    id: String,
    configuration: Option<LaunchConfiguration>,
) -> CommandResult<Game> {
    let (game, settings, permit) = {
        let mut count = state.activity.lock().map_err(|_| "操作锁不可用")?;
        crate::runtime::ensure_request_idle(*count, state.tasks.active())
            .map_err(|e| e.to_string())?;
        let pair = with_db(&state, |db| Ok((db.game(&id)?, db.settings()?)))?;
        crate::maintenance::check_rename_paths(&state.data, &[Path::new(&pair.0.install_path)])
            .map_err(|e| e.to_string())?;
        if state.imports.blocks_game(&pair.0) {
            return Err("该游戏涉及未恢复的导入文件操作，请先在导入页处理".into());
        }
        *count += 1;
        (pair.0, pair.1, LaunchPermit(state.activity.clone()))
    };
    let db = state.db.clone();
    let running = state.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let game = match configuration {
            Some(config) => launcher::with_configuration(game, config),
            None => game,
        };
        launcher::launch_with_runtime(&game, &settings, &running, || {
            let mut database = db
                .lock()
                .map_err(|_| Error::Validation("数据库锁不可用".into()))?;
            database.record_launch(&id)
        })
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn launch_history(state: State<'_, AppState>, id: String) -> CommandResult<Vec<String>> {
    with_db(&state, |db| db.launch_history(&id))
}
#[tauri::command]
async fn clear_library(
    state: State<'_, AppState>,
    confirmation: String,
) -> CommandResult<ResetReport> {
    if confirmation != "清空数据库" {
        return Err("请输入清空数据库以确认".into());
    }
    let activity = state.activity.clone();
    let tasks = state.tasks.clone();
    let imports = state.imports.clone();
    let db = state.db.clone();
    let data = state.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let count = activity.lock().map_err(|_| "操作锁不可用")?;
        if *count > 0 {
            return Err("启动请求尚未结束，请稍后重试".into());
        }
        // A worker can leave a recovery record just before it stops being active.
        if tasks.active() {
            return Err("已有扫描或登记任务，请先等待完成或取消".into());
        }
        if imports.has_pending_files() {
            return Err("仍有未完成导入，不能清空数据库；请先继续或撤回".into());
        }
        crate::maintenance::check_rename_paths(&data, &[]).map_err(|e| e.to_string())?;
        let job = tasks
            .begin("reset", String::new())
            .map_err(|e| e.to_string())?;
        let result = db
            .lock()
            .map_err(|_| "数据库锁不可用".to_string())
            .and_then(|mut db| db.clear_library().map_err(|e| e.to_string()));
        job.finish(result.as_ref().map(|_| vec![]).map_err(Clone::clone));
        if result.is_ok() {
            game_icons::clear(&data);
            tasks.clear_finished().map_err(|e| e.to_string())?;
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn open_game_folder(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    with_db(&state, |db| launcher::open_folder(&db.game(&id)?))
}
#[tauri::command]
async fn open_directory(path: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        launcher::open_directory(Path::new(&path)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn list_editable_saves(
    state: State<'_, AppState>,
    game_id: String,
) -> CommandResult<crate::save_editor::Catalog> {
    let game = with_db(&state, |db| db.game(&game_id))?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::save_editor::list(&game).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn read_editable_save(
    state: State<'_, AppState>,
    game_id: String,
    save_id: String,
    password: Option<String>,
) -> CommandResult<crate::save_editor::Document> {
    let game = with_db(&state, |db| db.game(&game_id))?;
    let external = state.external_saves.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let password = password.map(zeroize::Zeroizing::new);
        if save_id.starts_with("external-") {
            external.read(&game, &save_id)
        } else {
            crate::save_editor::read_with_password(
                &game,
                &save_id,
                password.as_ref().map(|p| p.as_str()),
            )
        }
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn apply_save_edits(
    state: State<'_, AppState>,
    game_id: String,
    save_id: String,
    revision: String,
    changes: Vec<crate::save_editor::Change>,
    source_trusted: Option<bool>,
    password: Option<String>,
) -> CommandResult<crate::save_editor::Document> {
    let (game, permit) = save_write_permit(&state, &game_id)?;
    let external = state.external_saves.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let password = password.map(zeroize::Zeroizing::new);
        if save_id.starts_with("external-") {
            external.write(
                &game,
                &save_id,
                &revision,
                Some(&changes),
                source_trusted.unwrap_or(false),
            )
        } else {
            crate::save_editor::apply_with_password(
                &game,
                &save_id,
                &revision,
                &changes,
                source_trusted.unwrap_or(false),
                password.as_ref().map(|p| p.as_str()),
            )
        }
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
fn save_write_permit(
    state: &AppState,
    game_id: &str,
) -> CommandResult<(Game, crate::save_editor::WritePermit)> {
    crate::save_editor::WritePermit::acquire(state.activity.clone(), || {
        let game = state
            .db
            .lock()
            .map_err(|_| Error::Validation("数据库锁不可用".into()))?
            .game(game_id)?;
        crate::maintenance::check_rename_paths(&state.data, &[Path::new(&game.install_path)])?;
        if state.tasks.active() || state.imports.blocks_game(&game) {
            return Err(Error::Validation(
                "当前有管理器文件任务或该游戏的未恢复导入操作，请先完成或恢复后再保存存档".into(),
            ));
        }
        Ok(game)
    })
    .map_err(|e| e.to_string())
}
#[tauri::command]
async fn resign_renpy_save(
    state: State<'_, AppState>,
    game_id: String,
    save_id: String,
    revision: String,
    source_trusted: bool,
) -> CommandResult<crate::save_editor::Document> {
    let (game, permit) = save_write_permit(&state, &game_id)?;
    let external = state.external_saves.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        if save_id.starts_with("external-") {
            external.write(&game, &save_id, &revision, None, source_trusted)
        } else {
            crate::save_editor::resign(&game, &save_id, &revision, source_trusted)
        }
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_external_renpy_save(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    game_id: String,
) -> CommandResult<Option<crate::save_editor::Document>> {
    let game = with_db(&state, |db| db.game(&game_id))?;
    let external = state.external_saves.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .set_title("选择外部 Ren’Py 存档（.save 或 persistent）")
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        external
            .choose(&game, &path)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn release_external_saves(state: State<'_, AppState>, game_id: String) -> CommandResult<()> {
    state
        .external_saves
        .release(&game_id)
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn add_save_location(app: tauri::AppHandle, id: String, path: String) -> CommandResult<Game> {
    tauri::async_runtime::spawn_blocking(move || {
        with_game_edit(&app.state::<AppState>(), &id, |db| {
            db.add_save_location(&id, &path)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn find_save_locations(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<Vec<crate::save_discovery::SaveHint>> {
    let game = with_db(&state, |db| db.game(&id))?;
    tauri::async_runtime::spawn_blocking(move || {
        let (paths, hints) = if game.engine == "Unknown" {
            let candidate = scanner::analyze_game_controlled(&game, &|| false, &|_| {})
                .map_err(|e| e.to_string())?;
            (candidate.save_paths, candidate.save_hints)
        } else {
            crate::save_detection::detect_detail(
                Path::new(&game.install_path),
                &game.working_directory,
                &game.engine,
                game.game_executable(),
                &|| false,
            )
        };
        let mut results: Vec<_> = paths
            .into_iter()
            .map(|path| crate::save_discovery::SaveHint {
                path,
                reason: "匹配游戏的存档目录或槽位规则".into(),
                files: vec![],
                can_add: true,
            })
            .collect();
        results.extend(hints);
        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_save_watch(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<crate::save_watch::Started> {
    let game = with_db(&state, |db| db.game(&id))?;
    let sessions = state.save_watch.clone();
    let excluded = state.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = sessions.lock().map_err(|_| "文件监测不可用")?;
        if slot.as_ref().is_some_and(|s| !s.expired()) {
            return Err("已有存档定位正在进行".into());
        }
        let (session, started) =
            crate::save_watch::Session::start(Path::new(&game.install_path), &excluded)?;
        *slot = Some(session);
        Ok(started)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn finish_save_watch(
    state: State<'_, AppState>,
    token: String,
    cancel: bool,
) -> CommandResult<Option<crate::save_watch::WatchReport>> {
    let sessions = state.save_watch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = sessions.lock().map_err(|_| "文件监测不可用")?;
        if !slot.as_ref().is_some_and(|s| s.matches(&token)) {
            return if cancel {
                Ok(None)
            } else {
                Err("本次定位已结束，请重新开始。".into())
            };
        }
        let session = slot.take().ok_or("本次定位已结束")?;
        drop(slot);
        if cancel {
            Ok(None)
        } else {
            session.report().map(Some)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn open_save_folder(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> CommandResult<()> {
    let game = with_db(&state, |db| db.game(&id))?;
    tauri::async_runtime::spawn_blocking(move || {
        launcher::open_save_folder(&game, &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_save_directory(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    path: Option<String>,
) -> CommandResult<Option<String>> {
    let game = with_db(&state, |db| db.game(&id))?;
    tauri::async_runtime::spawn_blocking(move || {
        let initial = path
            .as_deref()
            .and_then(|p| launcher::save_folder(&game, p).ok())
            .or_else(|| {
                dunce::canonicalize(&game.install_path)
                    .ok()
                    .filter(|p| p.is_dir())
            });
        let mut picker = app.dialog().file().set_title("添加存档目录");
        if let Some(initial) = initial {
            picker = picker.set_directory(initial);
        }
        picker
            .blocking_pick_folder()
            .map(|file| {
                file.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn preview_mtool_bat(state: State<'_, AppState>, id: String) -> CommandResult<String> {
    with_db(&state, |db| {
        launcher::debug_bat(&db.game(&id)?, &db.settings()?)
    })
}
#[tauri::command]
fn suggest_version(folder: String, executable: Option<String>) -> (String, String) {
    crate::version::suggest(&folder, executable.as_deref())
}
#[tauri::command]
async fn choose_directory(app: tauri::AppHandle) -> CommandResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择目录")
            .blocking_pick_folder()
            .map(|file| {
                file.into_path()
                    .map(|p| p.display().to_string())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn selected_launch_engine(root: String, file: String) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        scanner::selected_engine(Path::new(&root), &file).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_launch_file(
    app: tauri::AppHandle,
    root: String,
    extension: Option<String>,
) -> CommandResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
        let picker = app.dialog().file().set_directory(&root);
        let picker = match extension.as_deref() {
            Some("exe") => picker
                .add_filter("本地 QSP 播放器", &["exe"])
                .set_title("选择游戏目录内的 QSP 播放器"),
            Some("qsp") => picker
                .add_filter("QSP 游戏文件", &["qsp"])
                .set_title("选择 QSP 主游戏文件"),
            None => picker
                .add_filter(
                    "常用启动文件",
                    &["exe", "bat", "html", "htm", "qsp", "gam", "swf"],
                )
                .add_filter("所有文件", &["*"])
                .set_title("选择游戏目录内的启动文件"),
            _ => return Err("不支持的文件类型".into()),
        };
        let selected = picker.blocking_pick_file();
        let Some(selected) = selected else {
            return Ok(None);
        };
        let selected = dunce::canonicalize(selected.into_path().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let relative = selected
            .strip_prefix(&root)
            .map_err(|_| "请选择这个游戏目录内的启动文件")?;
        let value = paths::path_text(relative).map_err(|e| e.to_string())?;
        if let Some(extension) = extension {
            paths::contained_file(&root, &value, &extension).map_err(|e| e.to_string())?;
        } else {
            paths::launch_file(&root, &value).map_err(|e| e.to_string())?;
        }
        Ok(Some(value))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn choose_working_directory(
    app: tauri::AppHandle,
    root: String,
    current: String,
) -> CommandResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = paths::working_directory(Path::new(&root), ".").map_err(|e| e.to_string())?;
        let initial = paths::working_directory(&root, &current).unwrap_or_else(|_| root.clone());
        let Some(selected) = app
            .dialog()
            .file()
            .set_title("选择游戏目录内的工作目录")
            .set_directory(initial)
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let selected = selected.into_path().map_err(|e| e.to_string())?;
        paths::relative_working_directory(&root, &selected)
            .map(Some)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
fn initialize(app: &tauri::AppHandle) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let data = app.path().app_local_data_dir()?;
    crate::data_directory::ensure_writable(&data)?;
    let data = dunce::canonicalize(data)?;
    #[cfg(windows)]
    let data_guard = crate::data_directory::InstanceGuard::acquire(&data)?;
    std::fs::create_dir_all(app.path().app_cache_dir()?)?;
    std::fs::create_dir_all(app.path().app_log_dir()?)?;
    let mut database = Database::open(&data.join(crate::data_directory::DATABASE))?;
    if let Err(error) = crate::maintenance::recover_rename(&mut database, &data) {
        eprintln!("Unable to resume directory rename: {error}");
    }
    app.manage(AppState {
        save_watch: Default::default(),
        #[cfg(windows)]
        _data_guard: data_guard,
        db: Arc::new(Mutex::new(database)),
        tasks: Arc::new(TaskManager::default()),
        activity: Arc::new(Mutex::new(0)),
        imports: Arc::new(ImportStore::open(data.join("imports"))?),
        data,
        deletion_plans: Arc::new(Mutex::new(std::collections::HashMap::new())),
        duplicate_plans: Arc::new(Mutex::new(std::collections::HashMap::new())),
        appdata_plans: Arc::new(Mutex::new(std::collections::HashMap::new())),
        relocation_plans: Arc::new(Mutex::new(std::collections::HashMap::new())),
        running: Arc::new(crate::runtime::RunningGames::default()),
        external_saves: Arc::new(crate::save_editor::ExternalSaves::default()),
    });
    // Create the WebView after validating and opening this build's data directory.
    let window =
        tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?.build()?;
    #[cfg(windows)]
    style_native_title_bar(&window);
    window.set_icon(crate::appearance::icon())?;
    if let Err(error) = crate::window_placement::position(&window) {
        eprintln!("Unable to position startup window: {error}");
        let _ = window.center();
    }
    window.show()?;
    let _ = window.set_focus();
    Ok(())
}

pub fn run() {
    let mut context = tauri::generate_context!();
    if let Some(root) = crate::data_directory::development_override(
        cfg!(windows),
        cfg!(debug_assertions) || tauri::is_dev(),
    ) {
        context.config_mut().app.app_directories_override = Some(
            tauri::utils::config::AppDirectoriesOverride::Root(root.into()),
        );
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Err(error) = initialize(&handle) {
                    handle
                        .dialog()
                        .message(format!("butter-manager 无法启动：{error}"))
                        .title("启动失败")
                        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
                        .blocking_show();
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // CloseRequested may be prevented by the frontend (dirty forms or active tasks).
            // Cancel only after the guarded window has actually been destroyed.
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<AppState>().tasks.cancel_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_data_directory,
            list_games,
            game_icon,
            choose_game_icon,
            save_game_icon,
            library_tags,
            set_game_favorite,
            edit_game_tags,
            set_game_favorites,
            set_game_play_statuses,
            rename_library_tag,
            delete_library_tag,
            choose_import_sources,
            discover_import_sources,
            start_import_analysis,
            import_matches,
            import_memories,
            forget_import_memory,
            import_plans,
            import_recovery_issues,
            preview_import_duplicate,
            recycle_import_duplicate,
            open_import_records,
            start_import_plan,
            start_import_apply,
            discard_import_plan,
            version_history,
            start_version_rollback,
            games_by_ids,
            sync_scan_metadata,
            preview_mtool_launch,
            start_library_check,
            start_duplicate_check,
            duplicate_results,
            duplicate_game_references,
            duplicate_reviews,
            set_duplicate_review,
            remove_game,
            preview_game_delete,
            delete_game_files,
            preview_renpy_appdata,
            recycle_renpy_appdata,
            preview_relocation,
            preview_library_relocation,
            apply_library_relocation,
            relocate_game,
            rename_game_directory,
            rename_recovery_status,
            retry_directory_rename,
            check_mtool,
            run_mtool,
            get_settings,
            save_settings,
            start_scan,
            job_page,
            cancel_job,
            skip_game,
            start_registration,
            save_game,
            start_game_analysis,
            start_deep_analysis,
            play_game,
            launch_history,
            clear_library,
            open_game_folder,
            open_directory,
            open_save_folder,
            start_save_watch,
            find_save_locations,
            add_save_location,
            finish_save_watch,
            list_editable_saves,
            read_editable_save,
            apply_save_edits,
            resign_renpy_save,
            choose_external_renpy_save,
            release_external_saves,
            choose_save_directory,
            preview_mtool_bat,
            choose_directory,
            choose_launch_file,
            selected_launch_engine,
            choose_working_directory,
            suggest_version
        ])
        .run(context)
        .expect("butter-manager 启动失败");
}

#[cfg(windows)]
fn style_native_title_bar(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };
    let Ok(hwnd) = window.hwnd() else { return };
    // COLORREF stores RGB in the low-to-high bytes; match the light-blue webview theme.
    for (attribute, color) in [
        (DWMWA_CAPTION_COLOR, 0x00ff_f5edu32),
        (DWMWA_TEXT_COLOR, 0x0050_2a18u32),
    ] {
        // SAFETY: the owned window handle is live; color remains valid during the synchronous call.
        // Older Windows versions may reject these optional colors; keep native controls usable.
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as _,
                attribute as u32,
                (&color as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}
