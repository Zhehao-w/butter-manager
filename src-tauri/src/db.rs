use crate::domain::{
    Error, Game, GameEdit, RegistrationEntry, RelocateGame, ResetReport, Result, ScanCandidate,
    Settings,
};
use crate::paths::{contained_file, normalize_alias, path_key, path_text, relative_path};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::path::Path;
use uuid::Uuid;

mod organization;
pub(crate) use organization::tag_name;

fn rebase_save_paths(
    tx: &rusqlite::Transaction<'_>,
    game: &Game,
    old: &Path,
    new: &Path,
) -> Result<()> {
    for path in &game.save_paths {
        let rebased = crate::maintenance::rebase_save(path, old, new);
        if rebased != *path {
            tx.execute(
                "UPDATE save_paths SET path=?3 WHERE game_id=?1 AND path=?2",
                params![game.id, path, rebased],
            )?;
        }
    }
    Ok(())
}

pub(crate) struct LatestUpdate {
    pub operation: String,
    pub path: String,
    pub config: crate::importer::VersionConfig,
}

pub struct Database {
    connection: Connection,
}

pub(crate) fn config_from_game(game: &Game) -> crate::importer::VersionConfig {
    crate::importer::VersionConfig {
        mtool_strategy: game.mtool_strategy,
        launch_arguments: game.launch_arguments.clone(),
        version: game.current_version.clone(),
        version_source: game.version_source.clone(),
        engine: game.engine.clone(),
        engine_source: "detected".into(),
        launch_source: "detected".into(),
        executable: game.main_executable.clone(),
        working_directory: game.working_directory.clone(),
        launch_type: game.launch_type.clone(),
        external_player: game.external_player.clone(),
        mtool_target: game.mtool_target_exe.clone(),
        mtool_loader: game.mtool_loader.clone(),
    }
}

fn launch_changed(edit: &GameEdit, existing: &Game) -> bool {
    edit.mtool_strategy
        .is_some_and(|value| value != existing.mtool_strategy)
        || edit
            .launch_arguments
            .as_ref()
            .is_some_and(|value| value != &existing.launch_arguments)
        || edit.launch_type != existing.launch_type
        || edit.main_executable != existing.main_executable
        || edit.external_player != existing.external_player
        || edit.mtool_target_exe != existing.mtool_target_exe
        || edit.mtool_loader != existing.mtool_loader
        || edit.working_directory != existing.working_directory
}

impl Database {
    #[cfg(test)]
    pub(crate) fn fail_version_commit(&self, fail: bool) -> Result<()> {
        if fail {
            self.connection.execute_batch("CREATE TEMP TRIGGER fail_version_commit BEFORE INSERT ON version_history BEGIN SELECT RAISE(ABORT,'fixture failure'); END;")?;
        } else {
            self.connection
                .execute_batch("DROP TRIGGER fail_version_commit;")?;
        }
        Ok(())
    }
    pub fn manual_launch(&self, id: &str) -> Result<bool> {
        Ok(self.connection.query_row(
            "SELECT launch_source='manual' FROM games WHERE id=?1",
            [id],
            |row| row.get(0),
        )?)
    }
    pub fn version_config(&self, id: &str) -> Result<crate::importer::VersionConfig> {
        let mut config = config_from_game(&self.game(id)?);
        let (engine, launch): (String, String) = self.connection.query_row(
            "SELECT engine_source,launch_source FROM games WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        config.engine_source = engine;
        config.launch_source = launch;
        Ok(config)
    }
    pub fn version_operation(&self, operation: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT status FROM version_history WHERE operation=?1",
                [operation],
                |r| r.get(0),
            )
            .optional()?)
    }
    pub fn version_history(&self, id: &str) -> Result<Vec<crate::importer::VersionHistory>> {
        self.game(id)?;
        Ok(self.connection.prepare("SELECT operation,old_version,new_version,status,created_at FROM version_history WHERE game_id=?1 ORDER BY sequence DESC")?
            .query_map([id], |r| Ok(crate::importer::VersionHistory { operation:r.get(0)?,old_version:r.get(1)?,new_version:r.get(2)?,status:r.get(3)?,created_at:r.get(4)? }))?
            .collect::<std::result::Result<Vec<_>,_>>()?)
    }
    pub fn ensure_latest_version(&self, id: &str, operation: &str) -> Result<()> {
        let latest: Option<String> = self.connection.query_row(
            "SELECT operation FROM version_history WHERE game_id=?1 AND status='committed' ORDER BY sequence DESC LIMIT 1", [id], |r| r.get(0)).optional()?;
        if latest.as_deref() != Some(operation) {
            return Err(Error::Validation("只能回退最近一次尚未回退的更新".into()));
        }
        Ok(())
    }
    pub(crate) fn latest_update_operations(
        &self,
    ) -> Result<std::collections::HashMap<String, LatestUpdate>> {
        let mut statement = self.connection.prepare(
            "SELECT game_id,operation,engine_source,launch_source FROM version_history JOIN (
                SELECT MAX(sequence) AS sequence FROM version_history
                WHERE status='committed' GROUP BY game_id
            ) USING (sequence) JOIN games ON games.id=game_id",
        )?;
        let mut rows = statement
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?)))
            })?
            .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
        let games = self.games_by_ids(&rows.keys().cloned().collect::<Vec<_>>())?;
        Ok(games
            .into_iter()
            .map(|game| {
                let (operation, engine_source, launch_source) = rows.remove(&game.id).unwrap();
                let config = crate::importer::VersionConfig {
                    engine_source,
                    launch_source,
                    ..config_from_game(&game)
                };
                (
                    game.id,
                    LatestUpdate {
                        operation,
                        path: game.install_path,
                        config,
                    },
                )
            })
            .collect())
    }
    fn write_version(
        tx: &rusqlite::Transaction<'_>,
        id: &str,
        config: &crate::importer::VersionConfig,
    ) -> Result<()> {
        tx.execute("UPDATE games SET current_version=?2,version_source=?3,engine=?4,engine_source=?5,launch_source=?6,main_executable=?7,working_directory=?8,launch_type=?9,external_player=?10,mtool_target_exe=?11,mtool_loader=?12,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
            params![id,config.version,config.version_source,config.engine,config.engine_source,config.launch_source,config.executable,config.working_directory,config.launch_type,
                config.external_player.as_ref().map(serde_json::to_string).transpose().map_err(|e| Error::Validation(e.to_string()))?,config.mtool_target,config.mtool_loader])?;
        crate::launch_arguments::parse(&config.launch_arguments)?;
        tx.execute(
            "UPDATE games SET mtool_strategy=?2 WHERE id=?1",
            params![id, config.mtool_strategy.as_str()],
        )?;
        tx.execute(
            "UPDATE games SET launch_arguments=?2 WHERE id=?1",
            params![id, config.launch_arguments],
        )?;
        Ok(())
    }
    pub fn commit_version(
        &mut self,
        id: &str,
        operation: &str,
        old: &crate::importer::VersionConfig,
        new: &crate::importer::VersionConfig,
    ) -> Result<()> {
        self.commit_version_with_memory(id, operation, old, new, None, None)
    }

    pub fn commit_version_with_memory(
        &mut self,
        id: &str,
        operation: &str,
        old: &crate::importer::VersionConfig,
        new: &crate::importer::VersionConfig,
        memory: Option<&crate::importer::MemoryProfile>,
        import: Option<&crate::importer::Item>,
    ) -> Result<()> {
        if self.version_operation(operation)?.as_deref() == Some("committed") {
            if self.version_config(id)? != *new {
                return Err(Error::Validation("提交记录与当前版本不一致".into()));
            }
            return Ok(());
        }
        if self.version_config(id)? != *old {
            return Err(Error::Validation("已有版本配置变化，未提交更新".into()));
        }
        if memory.is_some_and(|profile| !profile.valid()) {
            return Err(Error::Validation("关联记忆无效，请重新生成计划".into()));
        }
        let tx = self.connection.transaction()?;
        Self::write_version(&tx, id, new)?;
        if let Some(item) = import {
            if let Some(changes) = &item.selection.tag_changes {
                Self::apply_import_tags(&tx, id, item.folder_labels(), changes)?;
            }
        }
        // Version titles belong to the current identity; keep existing aliases untouched.
        tx.execute("INSERT INTO version_history(operation,game_id,old_version,new_version,status) VALUES(?1,?2,?3,?4,'committed')", params![operation,id,old.version,new.version])?;
        // Refresh the intake time and reopen completed games only on the first commit.
        tx.execute(
            "UPDATE games SET created_at=(SELECT created_at FROM version_history WHERE operation=?2 AND game_id=?1),
                play_status=CASE WHEN play_status='COMPLETED' THEN 'PLAYING' ELSE play_status END
             WHERE id=?1",
            params![id, operation],
        )?;
        if let Some(profile) = memory {
            let json = serde_json::to_string(profile)
                .map_err(|error| Error::Validation(error.to_string()))?;
            tx.execute("INSERT INTO import_memories(id,game_id,profile_key,profile) VALUES(?1,?2,?3,?4) ON CONFLICT(game_id,profile_key) DO UPDATE SET profile=excluded.profile,confirmed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
                params![Uuid::new_v4().to_string(), id, profile.key(), json])?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn rollback_version(
        &mut self,
        id: &str,
        operation: &str,
        new: &crate::importer::VersionConfig,
        old: &crate::importer::VersionConfig,
        auto_tags: Option<&[crate::domain::LibraryTag]>,
        restored_path: &Path,
    ) -> Result<()> {
        if self.version_operation(operation)?.as_deref() == Some("rolled_back") {
            return Ok(());
        }
        self.ensure_latest_version(id, operation)?;
        if !new.allows_rollback_from(&self.version_config(id)?) {
            return Err(Error::Validation(
                "当前启动配置变化，不能按旧计划回退".into(),
            ));
        }
        let mut legacy_tags = Vec::new();
        if auto_tags.is_none() {
            if let Some(labels) = restored_path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(crate::folder_tags::extract)
            {
                let mut game = self.game(id)?;
                game.tags.retain(|tag| !game.auto_tag_ids.contains(&tag.id));
                legacy_tags = labels.missing(&game);
                legacy_tags.truncate(32usize.saturating_sub(game.tags.len()));
            }
        }
        let tx = self.connection.transaction()?;
        Self::write_version(&tx, id, old)?;
        Self::clear_auto_tags(&tx, id)?;
        if let Some(tags) = auto_tags {
            // Never recreate deleted tags or override later manual assignments.
            for tag in tags {
                tx.execute(
                    "INSERT OR IGNORE INTO folder_tag_state(game_id,name_key,tag_id)
                    SELECT ?1,name_key,id FROM library_tags WHERE id=?2 AND name_key=?3
                    AND NOT EXISTS(SELECT 1 FROM game_tags WHERE game_id=?1 AND tag_id=?2)
                    AND (SELECT count(*) FROM game_tags WHERE game_id=?1)<32",
                    params![id, tag.id, normalize_alias(&tag.name)],
                )?;
                tx.execute("INSERT OR IGNORE INTO game_tags(game_id,tag_id) SELECT game_id,tag_id FROM folder_tag_state WHERE game_id=?1 AND tag_id=?2",params![id,tag.id])?;
            }
        } else {
            Self::add_folder_tags(&tx, id, &legacy_tags)?;
        }
        tx.execute(
            "UPDATE version_history SET status='rolled_back' WHERE operation=?1 AND game_id=?2",
            params![operation, id],
        )?;
        tx.commit()?;
        Ok(())
    }
    /// Rename metadata only after the import journal has recorded the filesystem transition.
    /// Idempotent for recovery after the transaction commits but before its checkpoint.
    pub fn write_import_identity(
        &mut self,
        id: &str,
        from: &crate::importer::GameIdentity,
        to: &crate::importer::GameIdentity,
    ) -> Result<()> {
        self.write_identity(id, from, to, None)
    }
    pub(crate) fn write_renamed_identity(
        &mut self,
        id: &str,
        from: &crate::importer::GameIdentity,
        to: &crate::importer::GameIdentity,
        version: &str,
        source: &str,
    ) -> Result<()> {
        self.write_identity(id, from, to, Some((version, source)))
    }
    fn write_identity(
        &mut self,
        id: &str,
        from: &crate::importer::GameIdentity,
        to: &crate::importer::GameIdentity,
        version: Option<(&str, &str)>,
    ) -> Result<()> {
        let game = self.game(id)?;
        let actual = crate::importer::GameIdentity::from_game(&game);
        if actual == *to {
            return Ok(());
        }
        if actual != *from {
            return Err(Error::Validation(
                "游戏名称或目录已修改，不能按导入记录改名".into(),
            ));
        }
        let root = dunce::canonicalize(&to.install_path)?;
        if self.registered_id(&root)?.is_some_and(|owner| owner != id) {
            return Err(Error::Validation("新目录已属于其他游戏".into()));
        }
        let tx = self.connection.transaction()?;
        tx.execute("UPDATE games SET display_title=?2,canonical_title=?3,install_path=?4,install_path_key=?5,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
            params![id,to.display_title,to.canonical_title,path_text(&root)?,path_key(&root)?])?;
        if let Some((value, source)) = version {
            tx.execute(
                "UPDATE games SET current_version=?2,version_source=?3 WHERE id=?1",
                params![id, value, source],
            )?;
        }
        rebase_save_paths(&tx, &game, Path::new(&from.install_path), &root)?;
        tx.commit()?;
        Ok(())
    }
    pub fn open(path: &Path) -> Result<Self> {
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;")?;
        let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > 16 {
            return Err(Error::Validation("数据库版本较新，当前程序无法打开".into()));
        }
        if version == 0 {
            connection.execute_batch("BEGIN IMMEDIATE;")?;
            if let Err(error) =
                connection.execute_batch(include_str!("../migrations/001_initial.sql"))
            {
                connection.execute_batch("ROLLBACK;")?;
                return Err(error.into());
            }
            connection.execute_batch("COMMIT;")?;
        }
        if version < 2 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/002_working_directory.sql"))?;
            transaction.commit()?;
        }
        if version < 3 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/003_launch_history.sql"))?;
            transaction.commit()?;
        }
        if version < 4 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/004_scan_workers.sql"))?;
            transaction.commit()?;
        }
        if version < 5 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/005_engine_source.sql"))?;
            transaction.commit()?;
        }
        if version < 6 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/006_launch_source.sql"))?;
            transaction.commit()?;
        }
        if version < 7 {
            connection.execute_batch("PRAGMA foreign_keys=OFF;")?;
            let migration = (|| -> Result<()> {
                let transaction = connection.unchecked_transaction()?;
                transaction.execute_batch(include_str!("../migrations/007_external_player.sql"))?;
                let violated = transaction
                    .prepare("PRAGMA foreign_key_check")?
                    .exists([])?;
                if violated {
                    return Err(Error::Validation("迁移发现关联记录损坏，已回滚".into()));
                }
                transaction.commit()?;
                Ok(())
            })();
            connection.execute_batch("PRAGMA foreign_keys=ON;")?;
            migration?;
        }
        if version < 8 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/008_play_status.sql"))?;
            transaction.commit()?;
        }
        if version < 9 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/009_version_history.sql"))?;
            transaction.commit()?;
        }
        if version < 10 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/010_duplicate_ignores.sql"))?;
            transaction.commit()?;
        }
        if version < 11 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/011_duplicate_reviews.sql"))?;
            transaction.commit()?;
        }
        if version < 12 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/012_import_memories.sql"))?;
            transaction.commit()?;
        }
        if version < 13 {
            let transaction = connection.unchecked_transaction()?;
            transaction
                .execute_batch(include_str!("../migrations/013_library_organization.sql"))?;
            transaction.commit()?;
        }
        if version < 14 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/014_launch_arguments.sql"))?;
            transaction.commit()?;
        }
        if version < 15 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/015_mtool_strategy.sql"))?;
            transaction.commit()?;
        }
        if version < 16 {
            let transaction = connection.unchecked_transaction()?;
            transaction.execute_batch(include_str!("../migrations/016_folder_tags.sql"))?;
            transaction.commit()?;
        }
        Ok(Self { connection })
    }

    pub fn import_memories(
        &self,
        game_id: Option<&str>,
    ) -> Result<Vec<crate::importer::ImportMemory>> {
        if let Some(id) = game_id {
            self.game(id)?;
        }
        let rows = self.connection.prepare("SELECT id,game_id,profile,confirmed_at FROM import_memories WHERE (?1 IS NULL OR game_id=?1) ORDER BY confirmed_at DESC,id")?
            .query_map([game_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|(id, game_id, profile, confirmed_at)| {
                Ok(crate::importer::ImportMemory {
                    id,
                    game_id,
                    profile: serde_json::from_str(&profile)
                        .map_err(|error| Error::Validation(format!("关联记忆无法读取：{error}")))?,
                    confirmed_at,
                })
            })
            .collect()
    }

    pub fn forget_import_memory(&self, game_id: &str, memory_id: &str) -> Result<()> {
        self.game(game_id)?;
        if self.connection.execute(
            "DELETE FROM import_memories WHERE id=?1 AND game_id=?2",
            params![memory_id, game_id],
        )? != 1
        {
            return Err(Error::Validation("关联记忆已不存在，请刷新后重试".into()));
        }
        Ok(())
    }

    pub fn duplicate_reviews(&self) -> Result<Vec<crate::library_duplicates::DuplicateReview>> {
        Ok(self.connection.prepare("SELECT left_id,right_id,created_at,status FROM duplicate_reviews ORDER BY created_at DESC,left_id,right_id")?
            .query_map([], |r| Ok(crate::library_duplicates::DuplicateReview { left_id:r.get(0)?, right_id:r.get(1)?, created_at:r.get(2)?, status:r.get(3)? }))?
            .collect::<std::result::Result<Vec<_>,_>>()?)
    }

    pub fn set_duplicate_review(&self, left: &str, right: &str, status: &str) -> Result<()> {
        let (left, right) = crate::library_duplicates::ordered_pair(left, right)?;
        if matches!(status, "confirmed" | "excluded") {
            // The FK constraints validate both UUIDs without touching their files or metadata.
            self.connection.execute(
                "INSERT INTO duplicate_reviews(left_id,right_id,status) VALUES(?1,?2,?3) ON CONFLICT(left_id,right_id) DO UPDATE SET status=excluded.status",
                params![left, right, status],
            )?;
        } else if status == "pending" {
            self.connection.execute(
                "DELETE FROM duplicate_reviews WHERE left_id=?1 AND right_id=?2",
                params![left, right],
            )?;
        } else {
            return Err(Error::Validation("无效的重复确认状态".into()));
        }
        Ok(())
    }

    pub fn settings(&self) -> Result<Settings> {
        Ok(self.connection.query_row(
            "SELECT game_root,mtool_root,mtool_injector,mtool_runtime,scan_workers FROM settings WHERE id=1",
            [],
            |row| {
                Ok(Settings {
                    game_root: row.get(0)?,
                    mtool_root: row.get(1)?,
                    mtool_injector: row.get(2)?,
                    mtool_runtime: row.get(3)?,
                    scan_workers: row.get(4)?,
                })
            },
        )?)
    }

    pub fn save_settings(&self, mut settings: Settings) -> Result<Settings> {
        if ![1, 2, 4].contains(&settings.scan_workers) {
            return Err(Error::Validation("请选择 1、2 或 4 个扫描线程".into()));
        }
        for root in [&mut settings.game_root, &mut settings.mtool_root] {
            if !root.trim().is_empty() {
                let path = dunce::canonicalize(&*root)?;
                if !path.is_dir() {
                    return Err(Error::Validation("Root 必须是已存在目录".into()));
                }
                *root = path_text(&path)?;
            } else {
                root.clear();
            }
        }
        for path in [&settings.mtool_injector, &settings.mtool_runtime] {
            let path = relative_path(path)?;
            if !path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
            {
                return Err(Error::Validation(
                    "MTool injector / runtime 必须为相对 EXE 路径".into(),
                ));
            }
        }
        self.connection.execute("UPDATE settings SET game_root=?1,mtool_root=?2,mtool_injector=?3,mtool_runtime=?4,scan_workers=?5 WHERE id=1",
            params![settings.game_root, settings.mtool_root, settings.mtool_injector, settings.mtool_runtime,settings.scan_workers])?;
        Ok(settings)
    }

    pub fn registered_id(&self, path: &Path) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT id FROM games WHERE install_path_key=?1",
                [path_key(path)?],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn register(&mut self, candidates: &[ScanCandidate]) -> Result<Vec<String>> {
        let entries = candidates
            .iter()
            .map(|c| RegistrationEntry {
                mtool_strategy: crate::domain::MToolStrategy::from_evidence(
                    c,
                    c.executables.first().map(|exe| exe.relative_path.as_str()),
                )
                .unwrap_or_default(),
                launch_arguments: String::new(),
                candidate: c.clone(),
                executable: if let Some(qsp) = &c.qsp {
                    qsp.recommended_player.clone()
                } else {
                    c.executables.first().map(|v| v.relative_path.clone())
                },
                external_player: crate::external_player::qsp_config(c),
                version: c.suggested_version.clone(),
                version_source: c.version_source.clone(),
                working_directory: c.working_directory.clone(),
            })
            .collect::<Vec<_>>();
        self.register_entries(&entries, &|| false, &|_, _| {})
    }

    pub fn register_entries(
        &mut self,
        entries: &[RegistrationEntry],
        cancelled: &dyn Fn() -> bool,
        progress: &dyn Fn(usize, &str),
    ) -> Result<Vec<String>> {
        self.register_entries_with_ids(entries, cancelled, progress, None)
    }

    pub fn register_import(
        &mut self,
        entry: RegistrationEntry,
        id: &str,
        changes: Option<&crate::importer::TagChanges>,
    ) -> Result<String> {
        Ok(self
            .register_entries_with_ids(&[entry], &|| false, &|_, _| {}, Some((id, changes)))?
            .remove(0))
    }

    fn register_entries_with_ids(
        &mut self,
        entries: &[RegistrationEntry],
        cancelled: &dyn Fn() -> bool,
        progress: &dyn Fn(usize, &str),
        planned: Option<(&str, Option<&crate::importer::TagChanges>)>,
    ) -> Result<Vec<String>> {
        let transaction = self.connection.transaction()?;
        let mut ids = Vec::new();
        for (index, entry) in entries.iter().enumerate() {
            if cancelled() {
                return Err(Error::Validation("登记已取消，尚未提交的记录已回滚".into()));
            }
            crate::launch_arguments::parse(&entry.launch_arguments)?;
            let candidate = &entry.candidate;
            let key = path_key(Path::new(&candidate.install_path))?;
            let existing = transaction
                .prepare_cached("SELECT id FROM games WHERE install_path_key=?1")?
                .query_row([&key], |r| r.get::<_, String>(0))
                .optional()?;
            if let Some(id) = existing {
                if planned.is_some_and(|(expected, _)| expected != id) {
                    return Err(Error::Validation(
                        "目标被其他游戏记录占用，导入已停止".into(),
                    ));
                }
                ids.push(id);
                progress(index + 1, &candidate.install_path);
                continue;
            }
            let id = planned.map_or_else(
                || Uuid::new_v4().to_string(),
                |(expected, _)| expected.to_owned(),
            );
            if let Some(config) = &entry.external_player {
                crate::external_player::validate(
                    Path::new(&candidate.install_path),
                    entry.executable.as_deref(),
                    config,
                )?;
            }
            let mtool = entry.external_player.is_none()
                && candidate.mtool_detected
                && entry.executable.as_ref().is_some_and(|file| {
                    Path::new(file)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
                });
            let mode = if entry.external_player.is_some() {
                "EXTERNAL_PLAYER"
            } else if mtool {
                "MTOOL"
            } else {
                "DIRECT"
            };
            let work = if mtool { "." } else { &entry.working_directory };
            let source = if planned.is_some()
                || (entry.external_player.is_none()
                    && entry.executable.as_deref()
                        != candidate
                            .executables
                            .first()
                            .map(|e| e.relative_path.as_str()))
            {
                "manual"
            } else {
                "detected"
            };
            // Import already has a confirmed (possibly manually edited) title.
            let title = candidate
                .folder_tags
                .as_ref()
                .filter(|_| planned.is_none())
                .map_or(&candidate.suggested_title, |labels| &labels.title);
            transaction.prepare_cached("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,main_executable,engine,current_version,version_source,working_directory,launch_type,mtool_target_exe,launch_source,engine_source) VALUES(?1,?2,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)")?.execute(params![id,title,candidate.install_path,key,entry.executable,candidate.engine,entry.version,entry.version_source,work,mode,if mtool { entry.executable.as_deref() } else { None },source])?;
            let labels = candidate
                .folder_tags
                .as_ref()
                .map_or(&[][..], |f| f.tags.as_slice());
            if let Some((_, Some(changes))) = planned {
                Self::apply_import_tags(&transaction, &id, labels, changes)?;
            } else {
                Self::add_folder_tags(&transaction, &id, labels)?;
            }
            transaction.execute(
                "UPDATE games SET mtool_strategy=?2 WHERE id=?1",
                params![id, entry.mtool_strategy.as_str()],
            )?;
            transaction.execute(
                "UPDATE games SET launch_arguments=?2 WHERE id=?1",
                params![id, entry.launch_arguments],
            )?;
            transaction.execute(
                "UPDATE games SET external_player=?2 WHERE id=?1",
                params![
                    id,
                    entry
                        .external_player
                        .as_ref()
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|e| Error::Validation(e.to_string()))?
                ],
            )?;
            for path in crate::save_detection::detect_for_engine(
                Path::new(&candidate.install_path),
                &entry.working_directory,
                &candidate.engine,
                entry.executable.as_deref(),
            ) {
                transaction.execute(
                    "INSERT OR IGNORE INTO save_paths(id,game_id,path) VALUES(?1,?2,?3)",
                    params![Uuid::new_v4().to_string(), id, path],
                )?;
            }
            ids.push(id);
            progress(index + 1, &candidate.install_path);
        }
        if cancelled() {
            return Err(Error::Validation("登记已取消，尚未提交的记录已回滚".into()));
        }
        transaction.commit()?;
        Ok(ids)
    }

    pub fn games(&self) -> Result<Vec<Game>> {
        self.load_games(None)
    }

    fn sync_save_paths(tx: &rusqlite::Transaction<'_>, game: &Game) -> Result<bool> {
        if !game.save_paths.is_empty() {
            return Ok(false);
        }
        let mut changed = false;
        for path in crate::save_detection::detect_for_engine(
            Path::new(&game.install_path),
            &game.working_directory,
            &game.engine,
            game.game_executable(),
        ) {
            changed |= tx.execute(
                "INSERT OR IGNORE INTO save_paths(id,game_id,path) VALUES(?1,?2,?3)",
                params![Uuid::new_v4().to_string(), game.id, path],
            )? > 0;
        }
        Ok(changed)
    }

    pub fn sync_scan_metadata(&mut self, candidates: &[ScanCandidate]) -> Result<Vec<Game>> {
        let ready: std::collections::HashMap<_, _> = candidates
            .iter()
            .filter(|c| c.status == "ready")
            .filter_map(|c| Some((c.registered_id.as_ref()?, c)))
            .collect();
        if ready.is_empty() {
            return Ok(vec![]);
        }
        let games = self.games_by_ids(&ready.keys().map(|id| (*id).clone()).collect::<Vec<_>>())?;
        let manual = self
            .connection
            .prepare("SELECT id FROM games WHERE launch_source='manual'")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        let tx = self.connection.transaction()?;
        let mut changed_ids = vec![];
        for mut game in games {
            let id = &game.id;
            let candidate = ready[id];
            if game.install_path != candidate.install_path {
                continue;
            }
            let root = Path::new(&game.install_path);
            let bakin = candidate.engine == "RPG Developer Bakin";
            let mut changed = Self::sync_folder_metadata(&tx, &game, candidate)?;
            // Unknown can always be filled. Refresh known engines only for verified upgrades.
            let verified_qsp = candidate.engine == "QSP"
                && candidate.qsp.as_ref().is_some_and(|q| {
                    q.game_files
                        .iter()
                        .any(|f| contained_file(root, f, "qsp").is_ok())
                });
            if game.engine != candidate.engine && candidate.engine != "Unknown"
                && (game.engine == "Unknown" || bakin || verified_qsp)
                && tx.execute(
                    "UPDATE games SET engine=?2,engine_source='detected' WHERE id=?1 AND (engine='Unknown' OR engine_source!='manual')",
                    params![id,candidate.engine],
                )? > 0 {
                game.engine.clone_from(&candidate.engine);
                changed = true;
            }
            if candidate.mtool_detected
                && candidate.qsp.is_none()
                && !manual.contains(id)
                && game.launch_type == "DIRECT"
                && game
                    .main_executable
                    .as_deref()
                    .is_some_and(|exe| contained_file(root, exe, "exe").is_ok())
            {
                tx.execute("UPDATE games SET launch_type='MTOOL',mtool_target_exe=main_executable,mtool_loader=NULL,working_directory='.',launch_source='detected' WHERE id=?1",[id])?;
                game.launch_type = "MTOOL".into();
                game.mtool_target_exe.clone_from(&game.main_executable);
                game.working_directory = ".".into();
                changed = true;
            }
            if bakin
                && game.engine == candidate.engine
                && game.launch_type == "MTOOL"
                && game.mtool_strategy == crate::domain::MToolStrategy::Inject
            {
                tx.execute(
                    "UPDATE games SET mtool_strategy='BAKIN',working_directory='.',launch_source='detected' WHERE id=?1",
                    [id],
                )?;
                game.working_directory = ".".into();
                changed = true;
            }
            changed |= Self::sync_save_paths(&tx, &game)?;
            if changed {
                tx.execute(
                    "UPDATE games SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
                    [id],
                )?;
                changed_ids.push(game.id);
            }
        }
        tx.commit()?;
        self.games_by_ids(&changed_ids)
    }

    pub fn remove_game(&mut self, id: &str) -> Result<Game> {
        let game = self.game(id)?;
        let transaction = self.connection.transaction()?;
        for table in ["aliases", "save_paths", "launch_history"] {
            transaction.execute(&format!("DELETE FROM {table} WHERE game_id=?1"), [id])?;
        }
        transaction.execute("DELETE FROM games WHERE id=?1", [id])?;
        transaction.commit()?;
        Ok(game)
    }

    pub fn relocate_game(&mut self, change: RelocateGame) -> Result<Game> {
        let game = self.game(&change.id)?;
        if game.install_path != change.expected_install_path {
            return Err(Error::Validation(
                "游戏目录已改变，请重新打开关联预览".into(),
            ));
        }
        let root = dunce::canonicalize(&change.install_path)?;
        if !root.is_dir() {
            return Err(Error::Validation("请选择已有游戏目录".into()));
        }
        if self.registered_id(&root)?.is_some_and(|id| id != game.id) {
            return Err(Error::Validation(
                "新目录已经属于另一个库记录，请先检查重复记录".into(),
            ));
        }
        if !["DIRECT", "MTOOL", "EXTERNAL_PLAYER"].contains(&change.launch_type.as_str()) {
            return Err(Error::Validation("请选择有效启动方式".into()));
        }
        if change.launch_type == "EXTERNAL_PLAYER" {
            let config = change
                .external_player
                .as_ref()
                .ok_or_else(|| Error::Validation("请配置外部播放器类型".into()))?;
            crate::external_player::validate(&root, change.main_executable.as_deref(), config)?;
        }
        if let Some(file) = &change.main_executable {
            crate::paths::launch_file(&root, file)?;
        }
        if change.launch_type == "MTOOL" {
            let target = change
                .mtool_target_exe
                .as_deref()
                .ok_or_else(|| Error::Validation("请为新目录选择 MTool target EXE".into()))?;
            contained_file(&root, target, "exe")?;
        }
        crate::paths::working_directory(&root, &change.working_directory)?;
        let transaction = self.connection.transaction()?;
        transaction.execute("UPDATE games SET install_path=?2,install_path_key=?3,main_executable=?4,working_directory=?5,launch_type=?6,mtool_target_exe=?7,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
            params![game.id, path_text(&root)?, path_key(&root)?, change.main_executable, change.working_directory, change.launch_type, change.mtool_target_exe])?;
        transaction.execute(
            "UPDATE games SET external_player=?2 WHERE id=?1",
            params![
                game.id,
                if change.launch_type == "EXTERNAL_PLAYER" {
                    change
                        .external_player
                        .as_ref()
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|e| Error::Validation(e.to_string()))?
                } else {
                    None
                }
            ],
        )?;
        rebase_save_paths(&transaction, &game, Path::new(&game.install_path), &root)?;
        transaction.commit()?;
        self.game(&game.id)
    }

    pub(crate) fn relocation_revision(&self) -> Result<(u64, i64)> {
        Ok((
            self.connection.total_changes(),
            self.connection
                .query_row("PRAGMA data_version", [], |row| row.get(0))?,
        ))
    }
    pub fn preview_library_relocation(
        &self,
        old: &str,
        new: &str,
        token: &str,
    ) -> Result<crate::library_relocation::Plan> {
        let revision = self.relocation_revision()?;
        let plan = crate::library_relocation::preview(
            self.games()?,
            self.settings()?,
            revision,
            old,
            new,
            token,
        )?;
        if self.relocation_revision()? != revision {
            return Err(Error::Validation("数据库已变化，请重新预览迁移".into()));
        }
        Ok(plan)
    }
    pub fn apply_library_relocation(
        &mut self,
        plan: &crate::library_relocation::Plan,
    ) -> Result<crate::library_relocation::Report> {
        crate::library_relocation::revalidate(plan)?;
        self.commit_library_relocation(plan)
    }
    pub(crate) fn commit_library_relocation(
        &mut self,
        plan: &crate::library_relocation::Plan,
    ) -> Result<crate::library_relocation::Report> {
        crate::library_relocation::ensure_migratable(plan)?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revision = (
            tx.total_changes(),
            tx.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))?,
        );
        if revision != plan.revision {
            return Err(Error::Validation("数据库已变化，请重新预览迁移".into()));
        }
        let games: std::collections::HashMap<_, _> =
            plan.games.iter().map(|game| (&game.id, game)).collect();
        let mut migrated = 0;
        for item in plan.view.items.iter().filter(|item| item.reason.is_none()) {
            let new = item
                .new_path
                .as_deref()
                .ok_or_else(|| Error::Validation("迁移预览缺少目标路径".into()))?;
            if tx.execute("UPDATE games SET install_path=?2,install_path_key=?3 WHERE id=?1 AND install_path=?4", params![item.id, new, path_key(Path::new(new))?, item.old_path])? != 1 {
                return Err(Error::Validation("游戏路径已变化，请重新预览迁移".into()));
            }
            let game = games
                .get(&item.id)
                .ok_or_else(|| Error::Validation("迁移游戏不存在".into()))?;
            rebase_save_paths(&tx, game, Path::new(&item.old_path), Path::new(new))?;
            migrated += 1;
        }
        tx.execute(
            "UPDATE settings SET game_root=?1 WHERE id=1 AND game_root!=?1",
            [&plan.view.new_root],
        )?;
        let mtool_migrated = plan.view.mtool.state == "ready";
        if mtool_migrated {
            tx.execute(
                "UPDATE settings SET mtool_root=?1 WHERE id=1 AND mtool_root!=?1",
                [plan
                    .view
                    .mtool
                    .new_path
                    .as_deref()
                    .ok_or_else(|| Error::Validation("迁移预览缺少 MTool 路径".into()))?],
            )?;
        }
        tx.commit()?;
        Ok(crate::library_relocation::Report {
            migrated,
            skipped: plan.view.items.len() - migrated,
            mtool_migrated,
            settings: self.settings()?,
            games: self.games()?,
        })
    }
    pub fn games_by_ids(&self, ids: &[String]) -> Result<Vec<Game>> {
        let mut result = Vec::new();
        for chunk in ids.chunks(900) {
            result.extend(self.load_games(Some(chunk))?);
        }
        Ok(result)
    }
    fn load_games(&self, ids: Option<&[String]>) -> Result<Vec<Game>> {
        let suffix = ids
            .map(|ids| format!(" WHERE id IN ({})", vec!["?"; ids.len()].join(",")))
            .unwrap_or_default();
        let query = format!("SELECT id,canonical_title,display_title,install_path,current_version,version_source,main_executable,engine,launch_type,mtool_target_exe,mtool_loader,created_at,updated_at,working_directory,last_launched_at,external_player,play_status,favorite,launch_arguments,mtool_strategy FROM games{suffix} ORDER BY display_title COLLATE NOCASE,id");
        let mut statement = self.connection.prepare(&query)?;
        let mut games = statement
            .query_map(rusqlite::params_from_iter(ids.unwrap_or_default()), |row| {
                Ok(Game {
                    mtool_strategy: crate::domain::MToolStrategy::parse(&row.get::<_, String>(19)?)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                19,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?,
                    id: row.get(0)?,
                    canonical_title: row.get(1)?,
                    display_title: row.get(2)?,
                    install_path: row.get(3)?,
                    current_version: row.get(4)?,
                    version_source: row.get(5)?,
                    main_executable: row.get(6)?,
                    engine: row.get(7)?,
                    launch_type: row.get(8)?,
                    mtool_target_exe: row.get(9)?,
                    mtool_loader: row.get(10)?,
                    created_at: row.get(11)?,
                    updated_at: row.get(12)?,
                    working_directory: row.get(13)?,
                    launch_arguments: row.get(18)?,
                    last_launched_at: row.get(14)?,
                    external_player: row
                        .get::<_, Option<String>>(15)?
                        .map(|value| {
                            serde_json::from_str(&value).map_err(|e| {
                                rusqlite::Error::FromSqlConversionFailure(
                                    15,
                                    rusqlite::types::Type::Text,
                                    Box::new(e),
                                )
                            })
                        })
                        .transpose()?,
                    play_status: crate::domain::PlayStatus::parse(&row.get::<_, String>(16)?)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                16,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?,
                    favorite: row.get(17)?,
                    tags: vec![],
                    auto_tag_ids: vec![],
                    ignored_folder_tags: vec![],
                    aliases: vec![],
                    save_paths: vec![],
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let index = games
            .iter()
            .enumerate()
            .map(|(i, g)| (g.id.clone(), i))
            .collect::<std::collections::HashMap<_, _>>();
        let relation_suffix = suffix.replace("WHERE id", "WHERE game_id");
        for (table, column) in [("aliases", "alias"), ("save_paths", "path")] {
            let mut statement = self.connection.prepare(&format!(
                "SELECT game_id,{column} FROM {table}{relation_suffix} ORDER BY rowid"
            ))?;
            let pairs = statement
                .query_map(rusqlite::params_from_iter(ids.unwrap_or_default()), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
            for pair in pairs {
                let (id, value) = pair?;
                if let Some(&i) = index.get(&id) {
                    if table == "aliases" {
                        games[i].aliases.push(value);
                    } else {
                        games[i].save_paths.push(value);
                    }
                }
            }
        }
        self.load_game_tags(&mut games)?;
        Ok(games)
    }
    pub fn game(&self, id: &str) -> Result<Game> {
        self.games_by_ids(&[id.to_owned()])?
            .pop()
            .ok_or_else(|| Error::Validation("游戏不存在".into()))
    }

    pub fn record_launch(&mut self, id: &str) -> Result<Game> {
        let transaction = self.connection.transaction()?;
        if transaction.execute(
            "UPDATE games SET last_launched_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),play_status=CASE WHEN play_status='COMPLETED' THEN 'COMPLETED' ELSE 'PLAYING' END WHERE id=?1",
            [id],
        )? != 1
        {
            return Err(Error::Validation("游戏不存在".into()));
        }
        transaction.execute("INSERT INTO launch_history(id,game_id,launched_at) SELECT ?1,id,last_launched_at FROM games WHERE id=?2", params![Uuid::new_v4().to_string(), id])?;
        transaction.commit()?;
        self.game(id)
    }
    pub fn launch_history(&self, id: &str) -> Result<Vec<String>> {
        self.game(id)?;
        let mut statement = self.connection.prepare("SELECT launched_at FROM launch_history WHERE game_id=?1 ORDER BY launched_at DESC,rowid DESC LIMIT 100")?;
        let values = statement
            .query_map([id], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(values)
    }
    /// Rebuild an empty schema, including settings. No filesystem paths from game records are used.
    pub fn clear_library(&mut self) -> Result<ResetReport> {
        self.connection.execute_batch("PRAGMA secure_delete=ON;")?;
        let transaction = self.connection.transaction()?;
        transaction.execute_batch("DROP TABLE folder_tag_state; DROP TABLE game_tags; DROP TABLE library_tags; DROP TABLE import_memories; DROP TABLE duplicate_reviews; DROP TABLE version_history; DROP TABLE launch_history; DROP TABLE aliases; DROP TABLE save_paths; DROP TABLE games; DROP TABLE settings;")?;
        transaction.execute_batch(include_str!("../migrations/001_initial.sql"))?;
        transaction.execute_batch(include_str!("../migrations/002_working_directory.sql"))?;
        transaction.execute_batch(include_str!("../migrations/003_launch_history.sql"))?;
        transaction.execute_batch(include_str!("../migrations/004_scan_workers.sql"))?;
        transaction.execute_batch(include_str!("../migrations/005_engine_source.sql"))?;
        transaction.execute_batch(include_str!("../migrations/006_launch_source.sql"))?;
        transaction.execute_batch(include_str!("../migrations/007_external_player.sql"))?;
        transaction.execute_batch(include_str!("../migrations/008_play_status.sql"))?;
        transaction.execute_batch(include_str!("../migrations/009_version_history.sql"))?;
        transaction.execute_batch(include_str!("../migrations/010_duplicate_ignores.sql"))?;
        transaction.execute_batch(include_str!("../migrations/011_duplicate_reviews.sql"))?;
        transaction.execute_batch(include_str!("../migrations/012_import_memories.sql"))?;
        transaction.execute_batch(include_str!("../migrations/013_library_organization.sql"))?;
        transaction.execute_batch(include_str!("../migrations/014_launch_arguments.sql"))?;
        transaction.execute_batch(include_str!("../migrations/015_mtool_strategy.sql"))?;
        transaction.execute_batch(include_str!("../migrations/016_folder_tags.sql"))?;
        transaction.commit()?;
        // Logical reset has committed. A compaction failure must not leave stale records in the UI.
        let warning = self.compact_reset_file().err().map(|error| {
            format!("记录已清空，但数据库压缩或日志清理未完成，请关闭其他实例后重试清空：{error}")
        });
        Ok(ResetReport {
            settings: self.settings()?,
            warning,
        })
    }
    fn compact_reset_file(&self) -> Result<()> {
        self.checkpoint_reset()?;
        self.connection.execute_batch("VACUUM;")?;
        self.checkpoint_reset()
    }
    fn checkpoint_reset(&self) -> Result<()> {
        let busy: i64 = self
            .connection
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        if busy != 0 {
            return Err(Error::Validation("数据库仍被其他连接占用".into()));
        }
        Ok(())
    }

    pub fn add_save_location(&mut self, id: &str, path: &str) -> Result<Game> {
        let mut game = self.game(id)?;
        let path = path.trim();
        let key = |s: &str| {
            s.trim()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_lowercase()
        };
        let wanted = key(path);
        if game.save_paths.iter().any(|p| key(p) == wanted) {
            return Ok(game);
        }
        let target = crate::deletion::resolve_save(&game, path)?;
        if !target.exists()
            || target.parent().is_none()
            || Path::new(&game.install_path).starts_with(&target)
        {
            return Err(Error::Validation("候选位置已失效，请重新查找存档".into()));
        }
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO save_paths(id,game_id,path) VALUES(?1,?2,?3)",
            params![Uuid::new_v4().to_string(), id, path],
        )?;
        game.updated_at = tx.query_row("UPDATE games SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1 RETURNING updated_at", [id], |r| r.get(0))?;
        tx.commit()?;
        game.save_paths.push(path.into());
        Ok(game)
    }

    #[cfg(test)]
    pub fn edit_game(&mut self, edit: GameEdit) -> Result<Game> {
        self.save_detail(edit, None)
    }

    pub fn save_detail(&mut self, mut edit: GameEdit, baseline: Option<Game>) -> Result<Game> {
        let existing = self.game(&edit.id)?;
        // A scan can commit before its response reaches the open detail.
        if let Some(base) = baseline {
            if base.id != existing.id || base.install_path != existing.install_path {
                return Err(Error::Validation("游戏位置已变化，请重新打开详情".into()));
            }
            if !launch_changed(&edit, &base) {
                edit.launch_type.clone_from(&existing.launch_type);
                edit.main_executable.clone_from(&existing.main_executable);
                edit.external_player.clone_from(&existing.external_player);
                edit.mtool_target_exe.clone_from(&existing.mtool_target_exe);
                edit.mtool_loader.clone_from(&existing.mtool_loader);
                edit.working_directory
                    .clone_from(&existing.working_directory);
                edit.launch_arguments = None;
                edit.mtool_strategy = None;
            }
            if edit.canonical_title == base.canonical_title {
                edit.canonical_title.clone_from(&existing.canonical_title);
            }
            if edit.display_title == base.display_title {
                edit.display_title.clone_from(&existing.display_title);
            }
            if edit.current_version == base.current_version {
                edit.current_version.clone_from(&existing.current_version);
            }
            if edit.engine == base.engine {
                edit.engine.clone_from(&existing.engine);
            }
            if edit.aliases == base.aliases {
                edit.aliases.clone_from(&existing.aliases);
            }
            if edit.save_paths == base.save_paths {
                edit.save_paths.clone_from(&existing.save_paths);
            }
            // Status has its own immediate-save command.
            edit.play_status.clone_from(&existing.play_status);
            if edit.tags.as_ref() == Some(&base.tags) {
                edit.tags = None;
            } else if let Some(tags) = &mut edit.tags {
                // Only apply the user's additions and removals to the latest assignments.
                let in_base = |id: &str| base.tags.iter().any(|t| t.id == id);
                let mut merged: Vec<_> = existing
                    .tags
                    .iter()
                    .filter(|t| !in_base(&t.id) || tags.iter().any(|e| e.id == t.id))
                    .cloned()
                    .collect();
                for tag in tags.iter().filter(|t| !in_base(&t.id)) {
                    if !merged
                        .iter()
                        .any(|t| normalize_alias(&t.name) == normalize_alias(&tag.name))
                    {
                        merged.push(tag.clone());
                    }
                }
                *tags = merged;
            }
        }
        let engine = edit.engine.trim();
        if engine.is_empty() || engine.chars().count() > 80 || engine.chars().any(char::is_control)
        {
            return Err(Error::Validation(
                "请填写有效引擎名称，最长 80 个字符".into(),
            ));
        }
        if edit.canonical_title.trim().is_empty()
            || edit.display_title.trim().is_empty()
            || edit.current_version.trim().is_empty()
        {
            return Err(Error::Validation(
                "标题和版本不能为空（未知版本请填写 Unknown）".into(),
            ));
        }
        if !["DIRECT", "MTOOL", "EXTERNAL_PLAYER"].contains(&edit.launch_type.as_str()) {
            return Err(Error::Validation("请选择有效启动方式".into()));
        }
        let launch_arguments = edit
            .launch_arguments
            .clone()
            .unwrap_or_else(|| existing.launch_arguments.clone());
        crate::launch_arguments::parse(&launch_arguments)?;
        let mtool_strategy = edit.mtool_strategy.unwrap_or(existing.mtool_strategy);
        if edit.launch_type == "MTOOL" && mtool_strategy == crate::domain::MToolStrategy::Bakin {
            edit.working_directory = ".".into();
        }
        // Metadata/status edits remain available even when launch files are missing.
        if launch_changed(&edit, &existing) {
            if edit.launch_type == "EXTERNAL_PLAYER" {
                let config = edit
                    .external_player
                    .as_ref()
                    .ok_or_else(|| Error::Validation("请配置外部播放器类型".into()))?;
                crate::external_player::validate(
                    Path::new(&existing.install_path),
                    edit.main_executable.as_deref(),
                    config,
                )?;
            } else {
                edit.external_player = None;
            }
            if let Some(exe) = &edit.main_executable {
                crate::paths::launch_file(Path::new(&existing.install_path), exe)?;
            }
            if edit.launch_type == "MTOOL" {
                if edit.mtool_target_exe.is_none() {
                    edit.mtool_target_exe = edit.main_executable.clone();
                }
                let target = edit
                    .mtool_target_exe
                    .as_deref()
                    .ok_or_else(|| Error::Validation("请配置 MTool target EXE".into()))?;
                contained_file(Path::new(&existing.install_path), target, "exe")?;
                if let Some(loader) = edit
                    .mtool_loader
                    .as_deref()
                    .filter(|_| mtool_strategy == crate::domain::MToolStrategy::Inject)
                {
                    let path = relative_path(loader)?;
                    if !path
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("dll"))
                    {
                        return Err(Error::Validation("loader 必须为相对 DLL 路径".into()));
                    }
                }
            }
            crate::paths::working_directory(
                Path::new(&existing.install_path),
                &edit.working_directory,
            )?;
        }
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "UPDATE games SET canonical_title=?2, display_title=?3,
             version_source=CASE WHEN current_version<>?4 THEN 'manual' ELSE version_source END,
             current_version=?4,
             engine_source=CASE WHEN engine<>?5 THEN 'manual' ELSE engine_source END,
             engine=?5, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?1",
            params![
                edit.id,
                edit.canonical_title.trim(),
                edit.display_title.trim(),
                edit.current_version.trim(),
                engine
            ],
        )?;
        // Validation above can normalize the target and player. Compare the final values.
        if launch_changed(&edit, &existing) {
            transaction.execute(
                "UPDATE games SET main_executable=?2, launch_type=?3, mtool_target_exe=?4,
                 mtool_loader=?5, working_directory=?6, mtool_strategy=?7, launch_arguments=?8,
                 external_player=?9, launch_source='manual' WHERE id=?1",
                params![
                    edit.id,
                    edit.main_executable,
                    edit.launch_type,
                    edit.mtool_target_exe,
                    edit.mtool_loader,
                    edit.working_directory,
                    mtool_strategy.as_str(),
                    launch_arguments,
                    edit.external_player
                        .as_ref()
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|e| Error::Validation(e.to_string()))?
                ],
            )?;
        }
        if edit.play_status != existing.play_status {
            transaction.execute(
                "UPDATE games SET play_status=?2 WHERE id=?1",
                params![edit.id, edit.play_status.as_str()],
            )?;
        }
        if let Some(tags) = &edit.tags {
            Self::replace_game_tags(&transaction, &edit.id, tags)?;
        }
        // Replace metadata only; never delete or mutate anything in a game directory.
        if edit.aliases != existing.aliases {
            transaction.execute("DELETE FROM aliases WHERE game_id=?1", [&edit.id])?;
            for alias in &edit.aliases {
                let alias = alias.trim();
                if alias.is_empty() {
                    continue;
                }
                transaction.execute("INSERT OR IGNORE INTO aliases(id,game_id,alias,normalized_alias,source) VALUES(?1,?2,?3,?4,'manual')",
                params![Uuid::new_v4().to_string(), edit.id, alias, normalize_alias(alias)])?;
            }
        }
        if edit.save_paths != existing.save_paths {
            transaction.execute("DELETE FROM save_paths WHERE game_id=?1", [&edit.id])?;
            for path in &edit.save_paths {
                let path = path.trim();
                if path.is_empty() {
                    continue;
                }
                if path.contains('\0') {
                    return Err(Error::Validation("存档路径包含无效字符".into()));
                }
                transaction.execute(
                    "INSERT OR IGNORE INTO save_paths(id,game_id,path) VALUES(?1,?2,?3)",
                    params![Uuid::new_v4().to_string(), edit.id, path],
                )?;
            }
        }
        transaction.commit()?;
        self.game(&edit.id)
    }
}

#[cfg(test)]
mod tests {
    fn memory_profile(temp: &Path) -> crate::importer::MemoryProfile {
        let source = temp.join("Moonlight Garden v0.8 汉化版");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("Moonlight.exe"), b"synthetic").unwrap();
        let candidate = crate::scanner::analyze_directory(&source).unwrap();
        crate::importer::MemoryProfile::from_candidate(&candidate, "Moonlight.exe").unwrap()
    }

    fn insert_memory_game(db: &Database, id: &str) {
        db.connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key) VALUES(?1,'月光庭院','月光庭院',?1,?1)", [id]).unwrap();
    }

    #[test]
    fn adding_a_found_location_persists_only_that_path_and_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("fixture");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("game.exe"), b"fixture").unwrap();
        let path = temp.path().join("db.sqlite");
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(&folder).unwrap()])
            .unwrap()
            .remove(0);
        std::fs::create_dir(folder.join("Slots")).unwrap();
        let before = db.game(&id).unwrap();
        let first = db.add_save_location(&id, "<GAME>/Slots").unwrap();
        let again = db.add_save_location(&id, r"<GAME>\Slots").unwrap();
        assert_eq!(first.updated_at, again.updated_at);
        assert_eq!(first.display_title, before.display_title);
        assert!(db.add_save_location(&id, "<GAME>/Missing").is_err());
        drop(db);
        assert_eq!(
            Database::open(&path).unwrap().game(&id).unwrap().save_paths,
            ["<GAME>/Slots"]
        );
    }

    #[test]
    fn schema_14_mtool_migration_keeps_old_strategy_and_persists_per_game_edits() {
        use crate::domain::MToolStrategy;
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("game");
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("Game.exe"), b"synthetic").unwrap();
        let path = temp.path().join("isolated.db");
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(&directory).unwrap()])
            .unwrap()
            .remove(0);
        db.record_launch(&id).unwrap();
        let before = serde_json::to_value(db.game(&id).unwrap()).unwrap();
        let history = db.launch_history(&id).unwrap();
        db.connection
            .execute_batch("DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy; PRAGMA user_version=14;")
            .unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(serde_json::to_value(db.game(&id).unwrap()).unwrap(), before);
        assert_eq!(db.launch_history(&id).unwrap(), history);
        let settings = db.settings().unwrap();
        let mut edit = draft(&db.game(&id).unwrap());
        edit.launch_type = "MTOOL".into();
        edit.mtool_target_exe = Some("Game.exe".into());
        edit.mtool_strategy = Some(MToolStrategy::Bakin);
        edit.working_directory = "missing-ignored-in-bakin".into();
        db.edit_game(edit).unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        let saved = db.game(&id).unwrap();
        assert_eq!(saved.mtool_strategy, MToolStrategy::Bakin);
        assert_eq!(saved.working_directory, ".");
        let mut legacy_edit = serde_json::to_value(draft(&saved)).unwrap();
        legacy_edit
            .as_object_mut()
            .unwrap()
            .remove("mtool_strategy");
        db.edit_game(serde_json::from_value(legacy_edit).unwrap())
            .unwrap();
        assert_eq!(db.game(&id).unwrap().mtool_strategy, MToolStrategy::Bakin);
        assert_eq!(
            db.settings().unwrap().mtool_injector,
            settings.mtool_injector
        );
        let mut legacy_game = before;
        legacy_game
            .as_object_mut()
            .unwrap()
            .remove("mtool_strategy");
        assert_eq!(
            serde_json::from_value::<Game>(legacy_game)
                .unwrap()
                .mtool_strategy,
            MToolStrategy::Inject
        );
        let mut invalid = serde_json::to_value(draft(&saved)).unwrap();
        invalid["mtool_strategy"] = serde_json::json!("SHELL");
        assert!(serde_json::from_value::<GameEdit>(invalid).is_err());
    }

    #[test]
    fn schema_13_arguments_migration_persists_clears_and_preserves_old_edit_callers() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("fixture");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"synthetic").unwrap();
        let path = temp.path().join("isolated.db");
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        db.record_launch(&id).unwrap();
        let before = serde_json::to_value(db.game(&id).unwrap()).unwrap();
        let history = db.launch_history(&id).unwrap();
        db.connection
            .execute_batch("DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy;ALTER TABLE games DROP COLUMN launch_arguments;PRAGMA user_version=13;")
            .unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(serde_json::to_value(db.game(&id).unwrap()).unwrap(), before);
        assert_eq!(db.launch_history(&id).unwrap(), history);
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            16
        );
        let mut edit = draft(&db.game(&id).unwrap());
        edit.launch_arguments = Some(r#"-dx11 --profile "my saves""#.into());
        db.edit_game(edit).unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(
            db.game(&id).unwrap().launch_arguments,
            r#"-dx11 --profile "my saves""#
        );
        let mut legacy = serde_json::to_value(draft(&db.game(&id).unwrap())).unwrap();
        legacy.as_object_mut().unwrap().remove("launch_arguments");
        db.edit_game(serde_json::from_value(legacy).unwrap())
            .unwrap();
        assert_eq!(
            db.game(&id).unwrap().launch_arguments,
            r#"-dx11 --profile "my saves""#
        );
        let mut edit = draft(&db.game(&id).unwrap());
        edit.launch_arguments = Some("\"unfinished".into());
        assert!(db.edit_game(edit).is_err());
        let mut edit = draft(&db.game(&id).unwrap());
        edit.launch_arguments = Some(String::new());
        db.edit_game(edit).unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert!(db.game(&id).unwrap().launch_arguments.is_empty());
        db.clear_library().unwrap();
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            16
        );
        assert!(db.games().unwrap().is_empty());
    }

    #[test]
    fn import_memory_upgrade_from_11_is_empty_and_preserves_library_records() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("fixture.db");
        let db = Database::open(&path).unwrap();
        insert_memory_game(&db, "game");
        db.connection
            .execute(
                "INSERT INTO aliases VALUES('alias','game','手动别名','手动别名','manual')",
                [],
            )
            .unwrap();
        let before = serde_json::to_string(&db.games().unwrap()).unwrap();
        db.connection
            .execute_batch("DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy;ALTER TABLE games DROP COLUMN launch_arguments;DROP TABLE game_tags;DROP TABLE library_tags;ALTER TABLE games DROP COLUMN favorite;DROP TABLE import_memories;PRAGMA user_version=11;")
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(serde_json::to_string(&db.games().unwrap()).unwrap(), before);
        assert!(db.import_memories(None).unwrap().is_empty());
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            16
        );
        assert!(!db
            .connection
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }

    #[test]
    fn import_memory_commit_is_atomic_persistent_and_forgotten_replays_stay_forgotten() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("fixture.db");
        let mut db = Database::open(&path).unwrap();
        insert_memory_game(&db, "game");
        let profile = memory_profile(temp.path());
        let old = db.version_config("game").unwrap();
        let mut new = old.clone();
        new.version = "v0.8".into();
        db.fail_version_commit(true).unwrap();
        assert!(db
            .commit_version_with_memory("game", "op", &old, &new, Some(&profile), None)
            .is_err());
        assert!(db.import_memories(None).unwrap().is_empty());
        assert_eq!(db.version_config("game").unwrap(), old);
        db.fail_version_commit(false).unwrap();
        // Failure writing memory also rolls back the version transaction.
        db.connection.execute_batch("CREATE TEMP TRIGGER fail_memory BEFORE INSERT ON import_memories BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(db
            .commit_version_with_memory("game", "op", &old, &new, Some(&profile), None)
            .is_err());
        assert_eq!(db.version_config("game").unwrap(), old);
        assert!(db.version_history("game").unwrap().is_empty());
        db.connection
            .execute_batch("DROP TRIGGER fail_memory;")
            .unwrap();
        db.commit_version_with_memory("game", "op", &old, &new, Some(&profile), None)
            .unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        let memory = db.import_memories(Some("game")).unwrap().remove(0);
        db.commit_version_with_memory("game", "op", &old, &new, Some(&profile), None)
            .unwrap();
        assert_eq!(db.import_memories(None).unwrap().len(), 1);
        db.forget_import_memory("game", &memory.id).unwrap();
        db.commit_version_with_memory("game", "op", &old, &new, Some(&profile), None)
            .unwrap();
        assert!(db.import_memories(None).unwrap().is_empty());
        assert!(db.game("game").unwrap().aliases.is_empty());
        db.rollback_version("game", "op", &new, &old, None, Path::new("game"))
            .unwrap();
        assert!(db.import_memories(None).unwrap().is_empty());
    }

    #[test]
    fn import_memory_collisions_deduplicate_per_game_and_follow_uuid_lifecycle() {
        let temp = tempfile::tempdir().unwrap();
        let mut db = Database::open(&temp.path().join("fixture.db")).unwrap();
        let profile = memory_profile(temp.path());
        for id in ["a", "b"] {
            insert_memory_game(&db, id);
            let old = db.version_config(id).unwrap();
            let mut new = old.clone();
            new.version = "v1".into();
            db.commit_version_with_memory(
                id,
                &format!("{id}-first"),
                &old,
                &new,
                Some(&profile),
                None,
            )
            .unwrap();
            db.rollback_version(
                id,
                &format!("{id}-first"),
                &new,
                &old,
                None,
                Path::new("game"),
            )
            .unwrap();
            assert!(!db.import_memories(Some(id)).unwrap().is_empty());
            db.commit_version_with_memory(
                id,
                &format!("{id}-second"),
                &old,
                &new,
                Some(&profile),
                None,
            )
            .unwrap();
        }
        assert_eq!(db.import_memories(None).unwrap().len(), 2);
        let a = db.import_memories(Some("a")).unwrap().remove(0);
        assert!(db.forget_import_memory("b", &a.id).is_err());
        db.connection.execute("UPDATE games SET canonical_title='重新命名',display_title='重新命名',install_path='moved',install_path_key='moved' WHERE id='a'", []).unwrap();
        assert_eq!(db.import_memories(Some("a")).unwrap()[0].id, a.id);
        db.remove_game("a").unwrap();
        assert_eq!(db.import_memories(None).unwrap().len(), 1);
        db.clear_library().unwrap();
        assert!(db.import_memories(None).unwrap().is_empty());
    }

    #[test]
    fn version_import_refreshes_added_time_and_preserves_unplayed_or_playing_status() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("library.db");
        let mut db = Database::open(&path).unwrap();
        db.connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,created_at) VALUES('game','game','game','game','game','2020-01-01T00:00:00.000Z')", []).unwrap();
        let original_time = db.game("game").unwrap().created_at;
        let old = db.version_config("game").unwrap();
        let mut new = old.clone();
        new.version = "v2".into();
        db.fail_version_commit(true).unwrap();
        assert!(db.commit_version("game", "update", &old, &new).is_err());
        assert_eq!(db.game("game").unwrap().created_at, original_time);
        assert_eq!(db.version_config("game").unwrap(), old);
        db.fail_version_commit(false).unwrap();
        db.commit_version("game", "update", &old, &new).unwrap();
        let imported = db.game("game").unwrap();
        let imported_time = imported.created_at;
        assert_eq!(imported.play_status, crate::domain::PlayStatus::Unplayed);
        assert!(imported_time > original_time);
        assert_eq!(
            imported_time,
            db.version_history("game").unwrap()[0].created_at
        );
        // Make accidental rewrites observable without clock delays in this temporary fixture.
        db.connection.execute("UPDATE version_history SET created_at='2021-01-01T00:00:00.000Z' WHERE operation='update'", []).unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        db.commit_version("game", "update", &old, &new).unwrap();
        assert_eq!(db.game("game").unwrap().created_at, imported_time);
        db.record_launch("game").unwrap();
        assert_eq!(db.game("game").unwrap().created_at, imported_time);
        db.rollback_version("game", "update", &new, &old, None, Path::new("game"))
            .unwrap();
        db.rollback_version("game", "update", &new, &old, None, Path::new("game"))
            .unwrap();
        assert_eq!(db.game("game").unwrap().created_at, imported_time);
        // A separate update refreshes again, even after a previous update was rolled back.
        db.connection
            .execute(
                "UPDATE games SET created_at='2022-01-01T00:00:00.000Z' WHERE id='game'",
                [],
            )
            .unwrap();
        db.commit_version("game", "next-update", &old, &new)
            .unwrap();
        let updated = db.game("game").unwrap();
        assert_eq!(updated.play_status, crate::domain::PlayStatus::Playing);
        assert!(updated.created_at.as_str() > "2022-01-01T00:00:00.000Z");
        assert_eq!(
            updated.created_at,
            db.version_history("game").unwrap()[0].created_at
        );
    }
    #[test]
    fn duplicate_reviews_upgrade_old_exclusions_and_persist_confirmations_in_one_table() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("reviews.db");
        let db = Database::open(&path).unwrap();
        for id in ["a", "b", "c"] {
            db.connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key) VALUES(?1,?1,?1,?1,?1)", [id]).unwrap();
        }
        let before = serde_json::to_string(&db.games().unwrap()).unwrap();
        db.connection
            .execute_batch("DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy;ALTER TABLE games DROP COLUMN launch_arguments;DROP TABLE game_tags;DROP TABLE library_tags;ALTER TABLE games DROP COLUMN favorite;DROP TABLE import_memories;DROP TABLE duplicate_reviews;")
            .unwrap();
        db.connection
            .execute_batch(include_str!("../migrations/010_duplicate_ignores.sql"))
            .unwrap();
        db.connection
            .execute(
                "INSERT INTO duplicate_ignores(left_id,right_id) VALUES('a','b')",
                [],
            )
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(db.duplicate_reviews().unwrap()[0].status, "excluded");
        assert!(!db
            .connection
            .prepare("SELECT name FROM sqlite_master WHERE name='duplicate_ignores'")
            .unwrap()
            .exists([])
            .unwrap());
        db.set_duplicate_review("b", "a", "confirmed").unwrap();
        db.set_duplicate_review("a", "b", "confirmed").unwrap();
        assert_eq!(db.duplicate_reviews().unwrap().len(), 1);
        assert!(db.set_duplicate_review("a", "b", "delete").is_err());
        assert_eq!(db.duplicate_reviews().unwrap()[0].status, "confirmed");
        assert_eq!(serde_json::to_string(&db.games().unwrap()).unwrap(), before);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(db.duplicate_reviews().unwrap()[0].status, "confirmed");
        db.set_duplicate_review("a", "b", "excluded").unwrap();
        assert_eq!(db.duplicate_reviews().unwrap()[0].status, "excluded");
        db.set_duplicate_review("a", "b", "pending").unwrap();
        assert!(db.duplicate_reviews().unwrap().is_empty());
    }
    #[test]
    fn duplicate_ignores_migrate_persist_undo_and_cascade_without_changing_game_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("library.db");
        let db = Database::open(&path).unwrap();
        for id in ["a", "b", "c"] {
            db.connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key) VALUES(?1,?1,?1,?1,?1)", [id]).unwrap();
        }
        let before = serde_json::to_string(&db.games().unwrap()).unwrap();
        db.connection
            .execute_batch(
                "DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy;ALTER TABLE games DROP COLUMN launch_arguments;DROP TABLE game_tags;DROP TABLE library_tags;ALTER TABLE games DROP COLUMN favorite;DROP TABLE import_memories;DROP TABLE duplicate_reviews;PRAGMA user_version=9;",
            )
            .unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        db.set_duplicate_review("b", "a", "excluded").unwrap();
        db.set_duplicate_review("a", "b", "excluded").unwrap();
        assert_eq!(db.duplicate_reviews().unwrap().len(), 1);
        assert!(db.set_duplicate_review("a", "a", "confirmed").is_err());
        assert!(db
            .set_duplicate_review("missing", "a", "confirmed")
            .is_err());
        assert_eq!(serde_json::to_string(&db.games().unwrap()).unwrap(), before);
        drop(db);
        db = Database::open(&path).unwrap();
        assert_eq!(db.duplicate_reviews().unwrap()[0].left_id, "a");
        db.set_duplicate_review("b", "a", "pending").unwrap();
        assert!(db.duplicate_reviews().unwrap().is_empty());
        for (a, b) in [("a", "b"), ("b", "c"), ("c", "a")] {
            db.set_duplicate_review(a, b, "confirmed").unwrap();
        }
        db.remove_game("a").unwrap();
        assert_eq!(db.duplicate_reviews().unwrap().len(), 1);
        assert_eq!(db.duplicate_reviews().unwrap()[0].left_id, "b");
        db.clear_library().unwrap();
        assert!(db.duplicate_reviews().unwrap().is_empty());
        assert!(db.games().unwrap().is_empty());
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            16
        );
        assert!(!db
            .connection
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }
    #[test]
    fn schema_nine_adds_empty_history_without_changing_old_library_values() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("fixture.db");
        let root = temp.path().join("game");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[crate::scanner::analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        db.record_launch(&id).unwrap();
        let before = serde_json::to_string(&db.game(&id).unwrap()).unwrap();
        let history = db.launch_history(&id).unwrap();
        db.connection
            .execute_batch(
                "DROP TABLE folder_tag_state;ALTER TABLE games DROP COLUMN mtool_strategy;ALTER TABLE games DROP COLUMN launch_arguments;DROP TABLE game_tags;DROP TABLE library_tags;ALTER TABLE games DROP COLUMN favorite;DROP TABLE import_memories;DROP TABLE duplicate_reviews;DROP TABLE version_history;PRAGMA user_version=8;",
            )
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            serde_json::to_string(&db.game(&id).unwrap()).unwrap(),
            before
        );
        assert_eq!(db.launch_history(&id).unwrap(), history);
        assert!(db.version_history(&id).unwrap().is_empty());
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            16
        );
        assert!(!db
            .connection
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }
    #[test]
    fn folder_tags_register_and_backfill_once_without_replacing_manual_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let folder = "月光花园 v1.20【去码补丁+全CG+dlc】";
        let root = temp.path().join(folder);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
        let mut db = Database::open(&temp.path().join("fixture.db")).unwrap();
        let mut scan = analyze_directory(&root).unwrap();
        let id = db.register(std::slice::from_ref(&scan)).unwrap().remove(0);
        let game = db.game(&id).unwrap();
        assert_eq!(game.display_title, "月光花园 v1.20");
        assert_eq!(game.current_version, "v1.20");
        assert_eq!(game.tags.len(), 3);
        assert!(root.exists());
        scan.registered_id = Some(id.clone());
        let mut edit: GameEdit =
            serde_json::from_value(serde_json::to_value(&game).unwrap()).unwrap();
        edit.display_title = "手动名称".into();
        edit.canonical_title = folder.into();
        edit.tags = Some(
            vec!["自定义", "ＤＬＣ"]
                .into_iter()
                .map(|name| crate::domain::LibraryTag {
                    id: String::new(),
                    name: name.into(),
                })
                .collect(),
        );
        db.edit_game(edit).unwrap();
        let mut incomplete = scan.clone();
        incomplete.status = "incomplete".into();
        assert!(db.sync_scan_metadata(&[incomplete]).unwrap().is_empty());
        let changed = db
            .sync_scan_metadata(std::slice::from_ref(&scan))
            .unwrap()
            .remove(0);
        assert_eq!(changed.display_title, "手动名称");
        assert_eq!(changed.canonical_title, game.canonical_title);
        assert_eq!(changed.tags.len(), 2);
        assert_eq!(changed.ignored_folder_tags.len(), 2);
        assert!(changed.tags.iter().any(|t| t.name == "自定义"));
        assert_eq!(db.library_tags().unwrap().len(), 4);
        assert!(db
            .sync_scan_metadata(std::slice::from_ref(&scan))
            .unwrap()
            .is_empty());
        assert_eq!(db.game(&id).unwrap().updated_at, changed.updated_at);
        scan.folder_tags = crate::folder_tags::extract("Game [新补丁]");
        let mut full: GameEdit =
            serde_json::from_value(serde_json::to_value(&changed).unwrap()).unwrap();
        full.display_title = folder.into();
        full.tags = Some(
            (0..32)
                .map(|i| crate::domain::LibraryTag {
                    id: String::new(),
                    name: format!("标签{i}"),
                })
                .collect(),
        );
        db.edit_game(full).unwrap();
        assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
        assert_eq!(db.game(&id).unwrap().display_title, folder);
    }

    #[test]
    fn scan_fills_only_unconfigured_saves_and_new_import_uses_target_relative_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("魔法少女");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
        let mut db = Database::open(&temp.path().join("test.db")).unwrap();
        let id = db
            .register(&[analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        let baseline = db.game(&id).unwrap();
        assert!(baseline.save_paths.is_empty());
        std::fs::create_dir_all(root.join("www/save")).unwrap();
        let mut candidate = analyze_directory(&root).unwrap();
        assert_eq!(candidate.save_paths, vec!["<GAME>/www/save"]);
        candidate.registered_id = Some(id.clone());
        let changed = db
            .sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap();
        assert_eq!(changed[0].save_paths, vec!["<GAME>/www/save"]);
        assert!(db
            .sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap()
            .is_empty());
        let mut stale = draft(&baseline);
        stale.display_title = "New title".into();
        let saved = db.save_detail(stale, Some(baseline)).unwrap();
        assert_eq!(saved.display_title, "New title");
        assert_eq!(saved.save_paths, changed[0].save_paths);
        let mut edit = draft(&changed[0]);
        edit.save_paths = vec!["<GAME>/自定义存档".into()];
        db.edit_game(edit).unwrap();
        assert!(db.sync_scan_metadata(&[candidate]).unwrap().is_empty());
        assert_eq!(db.game(&id).unwrap().save_paths, vec!["<GAME>/自定义存档"]);

        let target = temp.path().join("新游戏 日本語");
        std::fs::create_dir_all(target.join("SaveData")).unwrap();
        std::fs::write(target.join("Game.exe"), b"fixture").unwrap();
        let candidate = analyze_directory(&target).unwrap();
        let entry = RegistrationEntry {
            mtool_strategy: Default::default(),
            launch_arguments: String::new(),
            candidate,
            executable: Some("Game.exe".into()),
            external_player: None,
            version: "Unknown".into(),
            version_source: "manual".into(),
            working_directory: ".".into(),
        };
        let id = db.register_import(entry, "new-import", None).unwrap();
        assert_eq!(db.game(&id).unwrap().save_paths, vec!["<GAME>/SaveData"]);
    }

    #[test]
    fn scan_fills_empty_saves_using_saved_engine_working_directory_and_executable() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Novel");
        std::fs::create_dir_all(root.join("Actual")).unwrap();
        std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
        std::fs::write(root.join("Actual/Novel.exe"), b"fixture").unwrap();
        let mut db = Database::open(&temp.path().join("test.db")).unwrap();
        let id = db
            .register(&[analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        let mut edit = draft(&db.game(&id).unwrap());
        edit.main_executable = Some("Actual/Novel.exe".into());
        edit.working_directory = "Actual".into();
        edit.engine = "Ren'Py".into();
        edit.save_paths.clear();
        db.edit_game(edit).unwrap();
        std::fs::create_dir_all(root.join("Actual/game/saves")).unwrap();
        let mut scan = crate::scanner::analyze_quick_controlled(&root, &|| false, &|_| {}).unwrap();
        assert!(scan.save_paths.is_empty());
        assert_ne!(scan.working_directory, "Actual");
        assert_ne!(scan.engine, "Ren'Py");
        scan.registered_id = Some(id.clone());

        let changed = db.sync_scan_metadata(std::slice::from_ref(&scan)).unwrap();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].save_paths, vec!["<GAME>/Actual/game/saves"]);
        assert_eq!(changed[0].engine, "Ren'Py");
        assert_eq!(changed[0].working_directory, "Actual");
        assert_eq!(
            changed[0].main_executable.as_deref(),
            Some("Actual/Novel.exe")
        );
        assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
    }

    #[test]
    fn play_status_migration_and_manual_completed_survive_launches_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("status.db");
        let old = Connection::open(&path).unwrap();
        for migration in [
            include_str!("../migrations/001_initial.sql"),
            include_str!("../migrations/002_working_directory.sql"),
            include_str!("../migrations/003_launch_history.sql"),
            include_str!("../migrations/004_scan_workers.sql"),
            include_str!("../migrations/005_engine_source.sql"),
            include_str!("../migrations/006_launch_source.sql"),
            include_str!("../migrations/007_external_player.sql"),
        ] {
            old.execute_batch(migration).unwrap();
        }
        old.execute_batch("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,last_launched_at) VALUES('played','played','played','missing-a','missing-a','2020-01-01'),('new','new','new','missing-b','missing-b',NULL);").unwrap();
        drop(old);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(
            db.game("played").unwrap().play_status,
            crate::domain::PlayStatus::Playing
        );
        assert_eq!(
            db.game("new").unwrap().play_status,
            crate::domain::PlayStatus::Unplayed
        );
        let mut edit = draft(&db.game("new").unwrap());
        edit.play_status = crate::domain::PlayStatus::Completed;
        db.edit_game(edit).unwrap();
        assert_eq!(
            db.record_launch("new").unwrap().play_status,
            crate::domain::PlayStatus::Completed
        );
        let mut edit = draft(&db.game("new").unwrap());
        edit.play_status = crate::domain::PlayStatus::Unplayed;
        db.edit_game(edit).unwrap();
        assert_eq!(
            db.record_launch("new").unwrap().play_status,
            crate::domain::PlayStatus::Playing
        );
        drop(db);
        assert_eq!(
            Database::open(&path)
                .unwrap()
                .game("new")
                .unwrap()
                .play_status,
            crate::domain::PlayStatus::Playing
        );
        assert!(crate::domain::PlayStatus::parse("OTHER").is_err());
    }
    #[test]
    fn schema_seven_preserves_every_old_game_column_and_related_records() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("migration.db");
        let old = Connection::open(&path).unwrap();
        for migration in [
            include_str!("../migrations/001_initial.sql"),
            include_str!("../migrations/002_working_directory.sql"),
            include_str!("../migrations/003_launch_history.sql"),
            include_str!("../migrations/004_scan_workers.sql"),
            include_str!("../migrations/005_engine_source.sql"),
            include_str!("../migrations/006_launch_source.sql"),
        ] {
            old.execute_batch(migration).unwrap();
        }
        old.execute_batch("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,current_version,version_source,main_executable,engine,launch_type,mtool_target_exe,mtool_loader,working_directory,last_launched_at,engine_source,launch_source) VALUES('old','彼女 中文','Game','fixture','fixture','Final','manual','包装/game.exe','Unity','MTOOL','包装/game.exe','loaders/custom.dll','包装','2020-01-01','manual','manual'); INSERT INTO aliases VALUES('a','old','別名','別名','manual'); INSERT INTO save_paths VALUES('s','old','Save'); INSERT INTO launch_history VALUES('h','old','2020-01-01'); UPDATE settings SET scan_workers=4,game_root='fixture';").unwrap();
        let columns = "SELECT json_array(id,canonical_title,display_title,install_path,install_path_key,current_version,version_source,main_executable,engine,launch_type,mtool_target_exe,mtool_loader,created_at,updated_at,working_directory,last_launched_at,engine_source,launch_source) FROM games";
        let before: String = old.query_row(columns, [], |r| r.get(0)).unwrap();
        drop(old);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.connection
                .query_row(columns, [], |r| r.get::<_, String>(0))
                .unwrap(),
            before
        );
        assert_eq!(db.game("old").unwrap().aliases, vec!["別名"]);
        assert_eq!(db.game("old").unwrap().save_paths, vec!["Save"]);
        assert_eq!(db.launch_history("old").unwrap(), vec!["2020-01-01"]);
        assert_eq!(db.settings().unwrap().scan_workers, 4);
        assert!(!db
            .connection
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
        assert_eq!(
            db.connection
                .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert_eq!(
            db.connection
                .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn qsp_relative_config_survives_edit_reopen_relocation_and_reset() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("魔法少女");
        std::fs::create_dir(&root).unwrap();
        for file in ["game.qsp", "mod.qsp", "qspgui.exe", "プレイヤー.exe"] {
            std::fs::write(root.join(file), b"fixture").unwrap();
        }
        let mut candidate = analyze_directory(&root).unwrap();
        candidate.qsp.as_mut().unwrap().game_files = vec!["game.qsp".into()];
        candidate.qsp.as_mut().unwrap().recommended_player = Some("qspgui.exe".into());
        let path = temp.path().join("test.db");
        let mut db = Database::open(&path).unwrap();
        let id = db.register(&[candidate]).unwrap().remove(0);
        let mut edit = draft(&db.game(&id).unwrap());
        edit.main_executable = Some("プレイヤー.exe".into());
        edit.external_player.as_mut().unwrap().game_file = Some("mod.qsp".into());
        edit.save_paths = vec!["Save".into()];
        let saved = db.edit_game(edit).unwrap();
        assert_eq!(saved.launch_type, "EXTERNAL_PLAYER");
        assert_eq!(crate::maintenance::check_game(&saved).state, "available");
        std::fs::remove_file(root.join("mod.qsp")).unwrap();
        assert_eq!(
            crate::maintenance::check_game(&saved).state,
            "missing_launch"
        );
        std::fs::write(root.join("mod.qsp"), b"fixture").unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(db.game(&id).unwrap().external_player, saved.external_player);
        let new_root = temp.path().join("renamed");
        std::fs::rename(&root, &new_root).unwrap();
        let plan = crate::maintenance::relocation_plan(&saved, &new_root).unwrap();
        let moved = db.relocate_game(plan).unwrap();
        assert_eq!(moved.external_player, saved.external_player);
        assert_eq!(moved.id, id);
        assert_eq!(crate::maintenance::check_game(&moved).state, "available");
        db.clear_library().unwrap();
        assert!(db.games().unwrap().is_empty());
        assert!(new_root.join("mod.qsp").is_file());
    }
    use super::*;
    use crate::scanner::analyze_directory;
    #[test]
    fn relocation_preserves_identity_manual_metadata_history_and_rebases_only_internal_saves() {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let old = base.join("旧游戏 v1.2");
        std::fs::create_dir(&old).unwrap();
        std::fs::write(old.join("Game.exe"), b"game fixture").unwrap();
        std::fs::write(old.join("save.dat"), b"save fixture").unwrap();
        let mut db = Database::open(&temp.path().join("library.db")).unwrap();
        let id = db
            .register(&[analyze_directory(&old).unwrap()])
            .unwrap()
            .remove(0);
        let mut edit = draft(&db.game(&id).unwrap());
        edit.engine = "QSP".into();
        edit.current_version = "Manual".into();
        edit.aliases = vec!["Alias".into()];
        let external = temp.path().join("external-save").display().to_string();
        edit.save_paths = vec![
            old.join("save.dat").display().to_string(),
            external.clone(),
            "<GAME>\\save".into(),
        ];
        db.edit_game(edit).unwrap();
        db.record_launch(&id).unwrap();
        let before = db.game(&id).unwrap();
        let history = db.launch_history(&id).unwrap();
        let new = base.join("新目录 & 测试");
        // Simulate a user moving the folder before opening the manager's preview.
        std::fs::rename(&old, &new).unwrap();
        assert_eq!(
            crate::maintenance::check_game(&before).state,
            "missing_directory"
        );
        let plan = crate::maintenance::relocation_plan(&before, &new).unwrap();
        assert_eq!(db.game(&id).unwrap().install_path, before.install_path);
        let saved = db.relocate_game(plan).unwrap();
        assert_eq!(saved.id, before.id);
        assert_eq!(saved.aliases, before.aliases);
        assert_eq!(saved.current_version, before.current_version);
        assert_eq!(saved.engine, "QSP");
        assert_eq!(saved.created_at, before.created_at);
        assert_eq!(saved.last_launched_at, before.last_launched_at);
        assert_eq!(db.launch_history(&id).unwrap(), history);
        assert!(saved
            .save_paths
            .contains(&new.join("save.dat").display().to_string()));
        assert!(saved.save_paths.contains(&external));
        assert!(saved.save_paths.contains(&"<GAME>\\save".into()));
        assert_eq!(crate::maintenance::check_game(&saved).state, "available");
        assert_eq!(
            std::fs::read(new.join("save.dat")).unwrap(),
            b"save fixture"
        );
        assert_eq!(
            std::fs::read(new.join("Game.exe")).unwrap(),
            b"game fixture"
        );
        assert_eq!(
            db.connection
                .query_row("SELECT engine_source FROM games WHERE id=?1", [&id], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
            "manual"
        );
        drop(db);
        assert_eq!(
            Database::open(&temp.path().join("library.db"))
                .unwrap()
                .game(&id)
                .unwrap()
                .install_path,
            saved.install_path
        );
    }
    #[test]
    fn relocation_rejects_duplicate_paths_stale_previews_and_escaping_launch_files_without_changes()
    {
        let temp = tempfile::tempdir().unwrap();
        let mut db = Database::open(&temp.path().join("library.db")).unwrap();
        let mut ids = vec![];
        for name in ["First", "Second"] {
            let root = temp.path().join(name);
            std::fs::create_dir(&root).unwrap();
            std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
            ids.extend(db.register(&[analyze_directory(&root).unwrap()]).unwrap());
        }
        let first = db.game(&ids[0]).unwrap();
        let second = db.game(&ids[1]).unwrap();
        let duplicate =
            crate::maintenance::relocation_plan(&first, Path::new(&second.install_path)).unwrap();
        assert!(db.relocate_game(duplicate).is_err());
        let new = temp.path().join("New");
        std::fs::create_dir(&new).unwrap();
        let mut escaping = crate::maintenance::relocation_plan(&first, &new).unwrap();
        escaping.main_executable = Some("../First/Game.exe".into());
        assert!(db.relocate_game(escaping).is_err());
        let mut stale = crate::maintenance::relocation_plan(&first, &new).unwrap();
        stale.expected_install_path = "Old preview".into();
        assert!(db.relocate_game(stale).is_err());
        let after = db.game(&first.id).unwrap();
        assert_eq!(after.install_path, first.install_path);
        assert_eq!(after.updated_at, first.updated_at);
        assert_eq!(db.games().unwrap().len(), 2);
    }
    #[test]
    fn removing_one_record_preserves_other_records_settings_and_all_game_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("library.db");
        let mut db = Database::open(&path).unwrap();
        let mut ids = vec![];
        for name in ["First", "Second"] {
            let root = temp.path().join(name);
            std::fs::create_dir(&root).unwrap();
            std::fs::write(root.join("Game.exe"), b"game").unwrap();
            std::fs::write(root.join("save.dat"), b"save").unwrap();
            ids.extend(db.register(&[analyze_directory(&root).unwrap()]).unwrap());
        }
        let mut edit = draft(&db.game(&ids[0]).unwrap());
        edit.save_paths = vec!["save.dat".into()];
        db.edit_game(edit).unwrap();
        db.record_launch(&ids[0]).unwrap();
        let mut settings = db.settings().unwrap();
        settings.game_root = dunce::canonicalize(temp.path())
            .unwrap()
            .display()
            .to_string();
        db.save_settings(settings.clone()).unwrap();
        db.remove_game(&ids[0]).unwrap();
        assert!(db.game(&ids[0]).is_err());
        assert!(db.remove_game(&ids[0]).is_err());
        for table in ["aliases", "save_paths", "launch_history"] {
            assert_eq!(
                db.connection
                    .query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE game_id=?1"),
                        [&ids[0]],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                0
            );
        }
        assert_eq!(db.games().unwrap().len(), 1);
        assert_eq!(db.settings().unwrap().game_root, settings.game_root);
        for name in ["First", "Second"] {
            assert_eq!(
                std::fs::read(temp.path().join(name).join("save.dat")).unwrap(),
                b"save"
            );
            assert_eq!(
                std::fs::read(temp.path().join(name).join("Game.exe")).unwrap(),
                b"game"
            );
        }
        drop(db);
        assert_eq!(
            Database::open(&path).unwrap().games().unwrap()[0].id,
            ids[1]
        );
    }
    #[test]
    fn engine_migration_and_manual_override_survive_scan_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let path = root.join("library.db");
        let connection = Connection::open(&path).unwrap();
        for migration in [
            include_str!("../migrations/001_initial.sql"),
            include_str!("../migrations/002_working_directory.sql"),
            include_str!("../migrations/003_launch_history.sql"),
            include_str!("../migrations/004_scan_workers.sql"),
        ] {
            connection.execute_batch(migration).unwrap();
        }
        connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,engine,version_source) VALUES('old','Old','Old',?1,'fixture','Unity','unknown')", [root.to_str().unwrap()]).unwrap();
        drop(connection);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(db.game("old").unwrap().engine, "Unity");
        let created_at = db.game("old").unwrap().created_at;
        let mut edit = draft(&db.game("old").unwrap());
        edit.engine = "QSP".into();
        edit.save_paths = vec![root.join("save").display().to_string()];
        db.edit_game(edit).unwrap();
        let mut candidate = analyze_directory(&root).unwrap();
        assert_eq!(candidate.status, "ready");
        assert_eq!(candidate.install_path, db.game("old").unwrap().install_path);
        candidate.engine = "Ren'Py".into();
        candidate.registered_id = Some("old".into());
        db.sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap();
        assert_eq!(db.game("old").unwrap().engine, "QSP");
        assert_eq!(db.game("old").unwrap().current_version, "Unknown");
        drop(db);
        let mut db = Database::open(&path).unwrap();
        let saved = db.game("old").unwrap();
        assert_eq!(saved.engine, "QSP");
        assert_eq!(saved.created_at, created_at);
        assert_eq!(saved.save_paths.len(), 1);
        let mut edit = draft(&saved);
        edit.display_title = "Renamed".into();
        db.edit_game(edit.clone()).unwrap();
        assert!(db
            .sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap()
            .is_empty());
        edit.engine = "Unknown".into();
        db.edit_game(edit.clone()).unwrap();
        db.sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap();
        assert_eq!(db.game("old").unwrap().engine, "Ren'Py");
        edit.engine = "bad\nengine".into();
        assert!(db.edit_game(edit).is_err());
        assert_eq!(db.game("old").unwrap().engine, "Ren'Py");
        db.clear_library().unwrap();
        assert_eq!(
            db.connection
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            16
        );
    }
    #[test]
    fn document_edit_persists_without_loosening_mtool_exe_requirements() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("library.db");
        std::fs::write(temp.path().join("game.html"), b"fixture").unwrap();
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(temp.path()).unwrap()])
            .unwrap()
            .remove(0);
        let mut edit = draft(&db.game(&id).unwrap());
        edit.main_executable = Some("game.html".into());
        db.edit_game(edit.clone()).unwrap();
        edit.launch_type = "MTOOL".into();
        edit.mtool_target_exe = Some("game.html".into());
        edit.mtool_loader = Some("loader.dll".into());
        assert!(db.edit_game(edit).is_err());
        assert_eq!(db.game(&id).unwrap().launch_type, "DIRECT");
        drop(db);
        assert_eq!(
            Database::open(&path)
                .unwrap()
                .game(&id)
                .unwrap()
                .main_executable
                .as_deref(),
            Some("game.html")
        );
    }
    #[test]
    fn version_two_migration_history_and_full_reset_preserve_game_files() {
        let root = tempfile::tempdir().unwrap();
        let game_path = root.path().join("游戏Ver1.06");
        std::fs::create_dir(&game_path).unwrap();
        std::fs::write(game_path.join("Game.exe"), b"fixture").unwrap();
        std::fs::write(game_path.join("save.dat"), b"save-data").unwrap();
        let path = root.path().join("library.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(include_str!("../migrations/001_initial.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/002_working_directory.sql"))
            .unwrap();
        connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,created_at) VALUES('old','Old','Old','fixture','fixture','2020-01-01T00:00:00.000Z')", []).unwrap();
        drop(connection);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(
            db.game("old").unwrap().created_at,
            "2020-01-01T00:00:00.000Z"
        );
        assert!(db.game("old").unwrap().last_launched_at.is_none());
        assert!(db.launch_history("old").unwrap().is_empty());
        let id = db
            .register(&[analyze_directory(&game_path).unwrap()])
            .unwrap()
            .remove(0);
        let added = db.game(&id).unwrap().created_at;
        let launched = db.record_launch(&id).unwrap();
        assert_eq!(launched.created_at, added);
        assert_eq!(
            db.launch_history(&id).unwrap(),
            vec![launched.last_launched_at.unwrap()]
        );
        db.record_launch(&id).unwrap();
        assert_eq!(db.launch_history(&id).unwrap().len(), 2);
        assert!(db.record_launch("missing").is_err());
        let mut edit = draft(&db.game(&id).unwrap());
        edit.aliases = vec!["Alias".into()];
        edit.save_paths = vec!["save.dat".into()];
        db.edit_game(edit).unwrap();
        let mut settings = db.settings().unwrap();
        settings.game_root = path_text(root.path()).unwrap();
        db.save_settings(settings).unwrap();
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(db.launch_history(&id).unwrap().len(), 2);
        let report = db.clear_library().unwrap();
        assert!(report.warning.is_none());
        let defaults = report.settings;
        assert!(defaults.game_root.is_empty() && defaults.mtool_root.is_empty());
        assert_eq!(defaults.mtool_injector, "loaders/inject.exe");
        for table in ["games", "aliases", "save_paths", "launch_history"] {
            assert_eq!(
                db.connection
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        assert_eq!(
            std::fs::read(game_path.join("save.dat")).unwrap(),
            b"save-data"
        );
        assert!(game_path.join("Game.exe").is_file());
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert!(db.games().unwrap().is_empty());
        assert_eq!(
            db.register(&[analyze_directory(&game_path).unwrap()])
                .unwrap()
                .len(),
            1
        );
    }
    #[test]
    fn reset_reports_committed_empty_state_when_another_reader_blocks_compaction() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.db");
        let mut db = Database::open(&path).unwrap();
        db.register(&[analyze_directory(temp.path()).unwrap()])
            .unwrap();
        let reader = Connection::open(&path).unwrap();
        reader.execute_batch("BEGIN;").unwrap();
        assert_eq!(
            reader
                .query_row("SELECT COUNT(*) FROM games", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.connection
            .busy_timeout(std::time::Duration::from_millis(1))
            .unwrap();
        let report = db.clear_library().unwrap();
        assert!(report.warning.is_some());
        assert!(db.games().unwrap().is_empty());
        assert!(report.settings.game_root.is_empty());
        reader.execute_batch("ROLLBACK;").unwrap();
        assert!(db.clear_library().unwrap().warning.is_none());
    }
    #[test]
    fn version_one_migration_preserves_existing_library_and_settings() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("old.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(include_str!("../migrations/001_initial.sql"))
            .unwrap();
        connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,current_version) VALUES('old','旧游戏','旧游戏','fixture','fixture','Final')", []).unwrap();
        connection
            .execute(
                "INSERT INTO aliases VALUES('alias','old','日本語','日本語','manual')",
                [],
            )
            .unwrap();
        connection
            .execute("UPDATE settings SET game_root='saved-root' WHERE id=1", [])
            .unwrap();
        drop(connection);
        let db = Database::open(&path).unwrap();
        let game = db.game("old").unwrap();
        assert_eq!(game.current_version, "Final");
        assert_eq!(game.working_directory, ".");
        assert_eq!(game.aliases, vec!["日本語"]);
        assert_eq!(db.settings().unwrap().game_root, "saved-root");
        drop(db);
        assert!(Database::open(&path).is_ok());
    }
    #[test]
    fn batch_cancel_rolls_back_and_retry_uses_selected_exe_version_and_directory() {
        let temp = tempfile::tempdir().unwrap();
        let mut entries = vec![];
        for i in 0..3 {
            let path = temp.path().join(format!("game{i}"));
            std::fs::create_dir_all(path.join("包装")).unwrap();
            std::fs::write(path.join("包装/任意.exe"), b"fixture").unwrap();
            entries.push(RegistrationEntry {
                mtool_strategy: Default::default(),
                launch_arguments: String::new(),
                candidate: analyze_directory(&path).unwrap(),
                executable: Some("包装/任意.exe".into()),
                external_player: None,
                version: "Final / manual".into(),
                version_source: "manual".into(),
                working_directory: "包装".into(),
            });
        }
        let mut db = Database::open(&temp.path().join("test.db")).unwrap();
        let stop = std::cell::Cell::new(false);
        assert!(db
            .register_entries(&entries, &|| stop.get(), &|_, _| stop.set(true))
            .is_err());
        assert!(db.games().unwrap().is_empty());
        let ids = db
            .register_entries(&entries, &|| false, &|_, _| {})
            .unwrap();
        let games = db.games_by_ids(&ids).unwrap();
        assert_eq!(games.len(), 3);
        for game in games {
            assert_eq!(game.working_directory, "包装");
            assert_eq!(game.main_executable.as_deref(), Some("包装/任意.exe"));
            assert_eq!(game.current_version, "Final / manual");
            assert!(game.aliases.is_empty());
        }
        assert_eq!(
            db.register_entries(&entries, &|| false, &|_, _| {})
                .unwrap(),
            ids
        );
    }
    fn draft(game: &Game) -> GameEdit {
        GameEdit {
            mtool_strategy: None,
            launch_arguments: Some(game.launch_arguments.clone()),
            id: game.id.clone(),
            canonical_title: game.canonical_title.clone(),
            display_title: game.display_title.clone(),
            current_version: game.current_version.clone(),
            engine: game.engine.clone(),
            play_status: game.play_status.clone(),
            main_executable: game.main_executable.clone(),
            working_directory: game.working_directory.clone(),
            launch_type: game.launch_type.clone(),
            external_player: game.external_player.clone(),
            mtool_target_exe: None,
            mtool_loader: None,
            tags: None,
            aliases: game.aliases.clone(),
            save_paths: vec![],
        }
    }

    #[test]
    fn aliases_are_only_explicit_user_values_and_clearing_survives_save_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Game v1");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"fixture").unwrap();
        let path = temp.path().join("fixture.db");
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        assert!(db.game(&id).unwrap().aliases.is_empty());
        let mut edit = draft(&db.game(&id).unwrap());
        edit.aliases = vec!["my alias".into()];
        edit.save_paths = vec!["Save".into()];
        let saved = db.edit_game(edit).unwrap();
        assert_eq!(saved.aliases, vec!["my alias"]);
        let ids = |db: &Database| -> (String, String) {
            db.connection.query_row(
                "SELECT a.id, s.id FROM aliases a JOIN save_paths s USING(game_id) WHERE game_id=?1",
                [&id], |row| Ok((row.get(0)?,row.get(1)?)),
            ).unwrap()
        };
        let original_ids = ids(&db);
        let baseline = saved.clone();
        let mut edit = draft(&saved);
        edit.save_paths.clone_from(&saved.save_paths);
        edit.canonical_title = "Game v2".into();
        edit.play_status = crate::domain::PlayStatus::Completed;
        let saved = db.edit_game(edit).unwrap();
        assert_eq!(saved.aliases, vec!["my alias"]);
        // A second detail opened before the rename must not revert it on a version edit.
        let mut stale = draft(&baseline);
        stale.save_paths.clone_from(&baseline.save_paths);
        stale.current_version = "v2".into();
        let saved = db.save_detail(stale, Some(baseline)).unwrap();
        assert_eq!(saved.canonical_title, "Game v2");
        assert_eq!(saved.current_version, "v2");
        assert_eq!(saved.play_status, crate::domain::PlayStatus::Completed);
        assert_eq!(ids(&db), original_ids);
        let mut edit = draft(&saved);
        edit.aliases.clear();
        let saved = db.edit_game(edit).unwrap();
        assert!(saved.aliases.is_empty());
        db.edit_game(draft(&saved)).unwrap();
        drop(db);
        assert!(Database::open(&path)
            .unwrap()
            .game(&id)
            .unwrap()
            .aliases
            .is_empty());
        assert_eq!(std::fs::read(root.join("Game.exe")).unwrap(), b"fixture");
    }

    #[test]
    fn complete_scan_fills_any_unknown_engine_but_preserves_known_manual_engines() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("synthetic game");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("Game.exe"), b"synthetic EXE").unwrap();
        let path = temp.path().join("fixture.db");
        let mut db = Database::open(&path).unwrap();
        let id = db
            .register(&[analyze_directory(&root).unwrap()])
            .unwrap()
            .remove(0);
        let mut scan = analyze_directory(&root).unwrap();
        scan.registered_id = Some(id.clone());
        assert_eq!(db.game(&id).unwrap().engine, "Unknown");
        for engine in ["Unity", "RPG Maker MZ"] {
            db.connection
                .execute(
                    "UPDATE games SET engine='Unknown',engine_source='manual' WHERE id=?1",
                    [&id],
                )
                .unwrap();
            scan.engine = engine.into();
            scan.status = "incomplete".into();
            assert!(db.sync_scan_metadata(&[scan.clone()]).unwrap().is_empty());
            scan.status = "ready".into();
            let changed = db.sync_scan_metadata(&[scan.clone()]).unwrap();
            assert_eq!(changed.len(), 1);
            assert_eq!(changed[0].engine, engine);
        }
        let mut edit = draft(&db.game(&id).unwrap());
        edit.engine = "Unreal Engine".into();
        db.edit_game(edit).unwrap();
        scan.engine = "Unity".into();
        assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
        drop(db);
        assert_eq!(
            Database::open(&path).unwrap().game(&id).unwrap().engine,
            "Unreal Engine"
        );
    }

    #[test]
    fn completed_bakin_scan_upgrades_mtool_strategy_and_preserves_other_saved_configuration() {
        use crate::domain::MToolStrategy;
        for (source, strategy, known_engine) in [
            ("detected", MToolStrategy::Inject, false),
            ("manual", MToolStrategy::Inject, false),
            ("manual", MToolStrategy::Inject, true),
            ("detected", MToolStrategy::Bakin, false),
            ("manual", MToolStrategy::Bakin, false),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("synthetic Bakin");
            std::fs::create_dir_all(root.join("data")).unwrap();
            std::fs::write(root.join("みゆつれ.exe"), b"synthetic").unwrap();
            let mut db = Database::open(&temp.path().join("fixture.db")).unwrap();
            let id = db
                .register(&[analyze_directory(&root).unwrap()])
                .unwrap()
                .remove(0);
            assert_eq!(db.game(&id).unwrap().engine, "Unknown");
            let mut edit = draft(&db.game(&id).unwrap());
            if known_engine {
                edit.engine = "RPG Developer Bakin".into();
            }
            edit.launch_type = "MTOOL".into();
            edit.mtool_strategy = Some(strategy);
            edit.working_directory = "data".into();
            edit.launch_arguments = Some("-keep-direct-arguments".into());
            edit.mtool_loader = Some("loaders/keep-inactive.dll".into());
            db.edit_game(edit).unwrap();
            db.record_launch(&id).unwrap();
            // Import historically marked even an unrecognized engine as manual.
            db.connection
                .execute(
                    "UPDATE games SET engine_source=?2 WHERE id=?1",
                    params![id, source],
                )
                .unwrap();
            let before = db.version_config(&id).unwrap();
            for file in ["bakinplayer.exe", "bakinengine.dll", "data.rbpack"] {
                std::fs::write(root.join("data").join(file), b"synthetic").unwrap();
            }
            let mut scan =
                crate::scanner::analyze_quick_controlled(&root, &|| false, &|_| {}).unwrap();
            scan.registered_id = Some(id.clone());
            assert_eq!(scan.engine, "RPG Developer Bakin");
            let mut wrong_path = scan.clone();
            wrong_path.install_path = temp.path().join("unrelated").display().to_string();
            let mut incomplete = scan.clone();
            incomplete.status = "incomplete".into();
            let mut conflict = scan.clone();
            conflict.engine = "Unknown".into();
            assert!(db
                .sync_scan_metadata(&[wrong_path, incomplete, conflict])
                .unwrap()
                .is_empty());
            assert_eq!(db.version_config(&id).unwrap(), before);
            let changed = db.sync_scan_metadata(std::slice::from_ref(&scan)).unwrap();
            assert_eq!(changed.len(), 1);
            assert_eq!(changed[0].engine, "RPG Developer Bakin");
            assert!(changed[0].should_review_launch(db.manual_launch(&id).unwrap()));
            let mut expected = before;
            expected.engine = "RPG Developer Bakin".into();
            expected.engine_source = if known_engine { source } else { "detected" }.into();
            if strategy == MToolStrategy::Inject {
                expected.launch_source = "detected".into();
            }
            expected.mtool_strategy = MToolStrategy::Bakin;
            expected.working_directory = ".".into();
            assert_eq!(db.version_config(&id).unwrap(), expected);
            assert_eq!(db.launch_history(&id).unwrap().len(), 1);
            assert!(db
                .sync_scan_metadata(std::slice::from_ref(&scan))
                .unwrap()
                .is_empty());
            let mut edit = draft(&db.game(&id).unwrap());
            edit.engine = "My Manual Engine".into();
            edit.mtool_strategy = Some(MToolStrategy::Inject);
            edit.working_directory = "data".into();
            db.edit_game(edit).unwrap();
            let manual = db.version_config(&id).unwrap();
            assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
            assert_eq!(db.version_config(&id).unwrap(), manual);
            assert_eq!(
                std::fs::read(root.join("みゆつれ.exe")).unwrap(),
                b"synthetic"
            );
        }
    }

    #[test]
    fn bakin_scan_keeps_direct_launch_and_promotes_new_mtool_defaults_in_the_same_scan() {
        use crate::domain::MToolStrategy;
        for marker in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("synthetic Bakin");
            std::fs::create_dir_all(root.join("data")).unwrap();
            std::fs::write(root.join("Game.exe"), b"synthetic").unwrap();
            let mut db = Database::open(&temp.path().join("fixture.db")).unwrap();
            let id = db
                .register(&[analyze_directory(&root).unwrap()])
                .unwrap()
                .remove(0);
            let baseline = db.game(&id).unwrap();
            assert_eq!(baseline.launch_type, "DIRECT");
            for file in ["bakinplayer.exe", "bakinengine.dll", "data.rbpack"] {
                std::fs::write(root.join("data").join(file), b"synthetic").unwrap();
            }
            if marker {
                std::fs::write(root.join("Start with tool.bat"), b"not executed or parsed")
                    .unwrap();
            }
            let mut scan =
                crate::scanner::analyze_quick_controlled(&root, &|| false, &|_| {}).unwrap();
            scan.registered_id = Some(id.clone());
            assert_eq!(scan.engine, "RPG Developer Bakin");
            assert_eq!(scan.mtool_detected, marker);
            let saved = db.sync_scan_metadata(&[scan.clone()]).unwrap();
            assert_eq!(saved.len(), 1);
            let mut stale = draft(&baseline);
            stale.display_title = "Renamed".into();
            let merged = db.save_detail(stale, Some(baseline)).unwrap();
            assert_eq!(merged.engine, "RPG Developer Bakin");
            assert_eq!(merged.launch_type, saved[0].launch_type);
            assert_eq!(merged.mtool_strategy, saved[0].mtool_strategy);
            assert!(!db.manual_launch(&id).unwrap());
            assert_eq!(saved[0].engine, "RPG Developer Bakin");
            assert_eq!(
                saved[0].launch_type,
                if marker { "MTOOL" } else { "DIRECT" }
            );
            assert_eq!(
                saved[0].mtool_strategy,
                if marker {
                    MToolStrategy::Bakin
                } else {
                    MToolStrategy::Inject
                }
            );
            assert!(db.sync_scan_metadata(&[scan.clone()]).unwrap().is_empty());
            drop(db);
            let mut reopened = Database::open(&temp.path().join("fixture.db")).unwrap();
            assert_eq!(
                reopened.game(&id).unwrap().mtool_strategy,
                saved[0].mtool_strategy
            );
            if marker {
                // An explicit direct launch remains direct even with a package MTool marker.
                let mut edit = draft(&reopened.game(&id).unwrap());
                edit.launch_type = "DIRECT".into();
                edit.mtool_strategy = Some(MToolStrategy::Inject);
                reopened.edit_game(edit).unwrap();
                let before = reopened.version_config(&id).unwrap();
                assert!(reopened.sync_scan_metadata(&[scan]).unwrap().is_empty());
                assert_eq!(reopened.version_config(&id).unwrap(), before);
            }
            assert_eq!(std::fs::read(root.join("Game.exe")).unwrap(), b"synthetic");
        }
    }

    #[test]
    fn qsp_scan_refreshes_existing_engine_without_overwriting_launch_or_manual_engine() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("ETO");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("Qqsp.exe"), b"fixture").unwrap();
        let old = analyze_directory(&root).unwrap();
        let mut db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let id = db.register(&[old]).unwrap().remove(0);
        let original = db.game(&id).unwrap();
        std::fs::write(root.join("game.qsp"), b"fixture").unwrap();
        std::fs::write(root.join("start with tool.bat"), b"fixture").unwrap();
        let mut scan = crate::scanner::analyze_quick_controlled(&root, &|| false, &|_| {}).unwrap();
        scan.registered_id = Some(id.clone());
        let saved = db.sync_scan_metadata(&[scan.clone()]).unwrap().remove(0);
        assert_eq!(saved.engine, "QSP");
        assert_eq!(saved.launch_type, original.launch_type);
        assert_eq!(saved.main_executable, original.main_executable);
        assert!(saved.external_player.is_none());
        assert!(db.sync_scan_metadata(&[scan.clone()]).unwrap().is_empty());
        std::fs::create_dir_all(root.join("www/js")).unwrap();
        std::fs::write(root.join("www/js/rpg_core.js"), b"fixture").unwrap();
        let mut conflicting =
            crate::scanner::analyze_quick_controlled(&root, &|| false, &|_| {}).unwrap();
        assert_eq!(conflicting.engine, "Unknown");
        conflicting.registered_id = Some(id.clone());
        assert!(db
            .sync_scan_metadata(&[conflicting.clone()])
            .unwrap()
            .is_empty());
        assert_eq!(db.game(&id).unwrap().engine, "QSP");
        let mut edit = draft(&saved);
        edit.engine = "Custom Engine".into();
        db.edit_game(edit).unwrap();
        assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
        assert!(db
            .sync_scan_metadata(&[conflicting.clone()])
            .unwrap()
            .is_empty());
        assert_eq!(db.game(&id).unwrap().engine, "Custom Engine");
        let saved = db.game(&id).unwrap();
        assert_eq!(saved.launch_type, original.launch_type);
        assert_eq!(saved.main_executable, original.main_executable);
    }

    #[test]
    fn generated_bat_defaults_register_and_sync_mtool_without_overwriting_manual_launch_choices() {
        let temp = tempfile::tempdir().unwrap();
        let game_dir = temp.path().join("game");
        std::fs::create_dir_all(game_dir.join("wrapper")).unwrap();
        std::fs::write(game_dir.join("wrapper/任意.exe"), b"fixture").unwrap();
        let candidate = analyze_directory(&game_dir).unwrap();
        let mut db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        let id = db
            .register(std::slice::from_ref(&candidate))
            .unwrap()
            .remove(0);
        let original = db.game(&id).unwrap();
        db.record_launch(&id).unwrap();
        db.connection
            .execute("UPDATE games SET launch_source='legacy' WHERE id=?1", [&id])
            .unwrap();
        std::fs::write(
            game_dir.join("Start With Tool.bat"),
            b"not-read-by-quick-scan",
        )
        .unwrap();
        let mut scan =
            crate::scanner::analyze_quick_controlled(&game_dir, &|| false, &|_| {}).unwrap();
        scan.registered_id = Some(id.clone());
        let changed = db.sync_scan_metadata(&[scan.clone()]).unwrap();
        assert_eq!(changed.len(), 1);
        let saved = &changed[0];
        assert_eq!(saved.launch_type, "MTOOL");
        assert_eq!(saved.mtool_target_exe, saved.main_executable);
        assert!(saved.mtool_loader.is_none());
        assert_eq!(saved.working_directory, ".");
        assert_eq!(saved.id, original.id);
        assert_eq!(saved.aliases, original.aliases);
        assert_eq!(saved.current_version, original.current_version);
        assert_eq!(saved.created_at, original.created_at);
        assert_eq!(db.launch_history(&id).unwrap().len(), 1);
        assert!(db.sync_scan_metadata(&[scan.clone()]).unwrap().is_empty());
        let mut edit = draft(saved);
        edit.launch_type = "DIRECT".into();
        edit.mtool_target_exe = None;
        db.edit_game(edit).unwrap();
        assert!(db.sync_scan_metadata(&[scan.clone()]).unwrap().is_empty());
        drop(db);
        let mut db = Database::open(&temp.path().join("db.sqlite")).unwrap();
        assert!(db.sync_scan_metadata(&[scan]).unwrap().is_empty());
        assert_eq!(db.game(&id).unwrap().launch_type, "DIRECT");

        let second = temp.path().join("second");
        std::fs::create_dir(&second).unwrap();
        std::fs::write(second.join("非Game.exe"), b"fixture").unwrap();
        std::fs::write(second.join("与工具一同启动.bat"), b"not-read").unwrap();
        let detected =
            crate::scanner::analyze_quick_controlled(&second, &|| false, &|_| {}).unwrap();
        let id = db.register(&[detected]).unwrap().remove(0);
        let new = db.game(&id).unwrap();
        assert_eq!(new.launch_type, "MTOOL");
        assert_eq!(new.main_executable.as_deref(), Some("非Game.exe"));
        assert!(new.mtool_loader.is_none());
        let mut edit = draft(&new);
        edit.mtool_target_exe = None;
        assert_eq!(
            db.edit_game(edit).unwrap().mtool_target_exe,
            new.main_executable
        );
    }

    #[test]
    fn version_five_migration_adds_launch_source_without_changing_existing_game_fields() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("old.sqlite");
        let connection = Connection::open(&file).unwrap();
        for migration in [
            include_str!("../migrations/001_initial.sql"),
            include_str!("../migrations/002_working_directory.sql"),
            include_str!("../migrations/003_launch_history.sql"),
            include_str!("../migrations/004_scan_workers.sql"),
            include_str!("../migrations/005_engine_source.sql"),
        ] {
            connection.execute_batch(migration).unwrap();
        }
        connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,current_version,main_executable,launch_type,mtool_loader) VALUES('identity','old','old','missing','missing','Final','任意.exe','MTOOL','custom.dll')", []).unwrap();
        drop(connection);
        let db = Database::open(&file).unwrap();
        let game = db.game("identity").unwrap();
        assert_eq!(game.launch_type, "MTOOL");
        assert_eq!(game.current_version, "Final");
        assert_eq!(game.mtool_loader.as_deref(), Some("custom.dll"));
        assert_eq!(
            db.connection
                .query_row("SELECT launch_source FROM games", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "legacy"
        );
    }
    #[test]
    fn migration_registration_edit_and_reopen() {
        let root = tempfile::tempdir().unwrap();
        let game_dir = root.path().join("ゲーム v1.02");
        std::fs::create_dir(&game_dir).unwrap();
        std::fs::write(game_dir.join("主程序.exe"), b"fixture").unwrap();
        let candidate = analyze_directory(&game_dir).unwrap();
        let db_path = root.path().join("library.db");
        let mut db = Database::open(&db_path).unwrap();
        let ids = db.register(std::slice::from_ref(&candidate)).unwrap();
        assert_eq!(db.register(&[candidate]).unwrap(), ids);
        assert_eq!(db.games().unwrap().len(), 1);
        let game = db.game(&ids[0]).unwrap();
        let mut edit = draft(&game);
        edit.current_version = "Final / build 20261004".into();
        edit.aliases = vec!["中文名".into(), "日本語".into(), "English title".into()];
        edit.save_paths = vec!["<GAME>\\save".into(), "%APPDATA%\\测试".into()];
        db.edit_game(edit).unwrap();
        drop(db);
        let db = Database::open(&db_path).unwrap();
        let loaded = db.game(&ids[0]).unwrap();
        assert_eq!(loaded.current_version, "Final / build 20261004");
        assert_eq!(loaded.save_paths.len(), 2);
        assert!(loaded.aliases.contains(&"日本語".into()));
        assert!(game_dir.join("主程序.exe").is_file());
    }
    #[test]
    fn failed_metadata_transaction_rolls_back() {
        let root = tempfile::tempdir().unwrap();
        let mut db = Database::open(&root.path().join("library.db")).unwrap();
        let candidate = analyze_directory(root.path()).unwrap();
        let id = db.register(&[candidate]).unwrap().remove(0);
        let game = db.game(&id).unwrap();
        let mut edit = draft(&game);
        edit.display_title = "should roll back".into();
        edit.save_paths = vec!["invalid\0path".into()];
        assert!(db.edit_game(edit).is_err());
        assert_eq!(db.game(&id).unwrap().display_title, game.display_title);
        assert_eq!(db.game(&id).unwrap().aliases, game.aliases);
    }
    #[test]
    fn settings_validate_roots_and_relative_programs() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(&root.path().join("library.db")).unwrap();
        let mut settings = db.settings().unwrap();
        settings.game_root = path_text(root.path()).unwrap();
        settings.mtool_injector = "../inject.exe".into();
        assert!(db.save_settings(settings).is_err());
        assert!(db.settings().unwrap().game_root.is_empty());
    }
    #[test]
    fn scan_workers_migrate_persist_validate_and_reset_without_changing_games() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("v3.db");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(include_str!("../migrations/001_initial.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/002_working_directory.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/003_launch_history.sql"))
            .unwrap();
        connection.execute("INSERT INTO games(id,canonical_title,display_title,install_path,install_path_key,current_version) VALUES('old','旧游戏','旧游戏','fixture','fixture','Final')", []).unwrap();
        connection
            .execute(
                "UPDATE settings SET game_root=?1 WHERE id=1",
                [path_text(root.path()).unwrap()],
            )
            .unwrap();
        drop(connection);
        let db = Database::open(&path).unwrap();
        assert_eq!(db.settings().unwrap().scan_workers, 2);
        assert_eq!(
            db.settings().unwrap().game_root,
            path_text(root.path()).unwrap()
        );
        assert_eq!(db.game("old").unwrap().current_version, "Final");
        let mut settings = db.settings().unwrap();
        settings.scan_workers = 4;
        db.save_settings(settings.clone()).unwrap();
        settings.scan_workers = 8;
        assert!(db.save_settings(settings).is_err());
        assert_eq!(db.settings().unwrap().scan_workers, 4);
        drop(db);
        let mut db = Database::open(&path).unwrap();
        assert_eq!(db.settings().unwrap().scan_workers, 4);
        assert_eq!(db.games().unwrap().len(), 1);
        assert_eq!(db.clear_library().unwrap().settings.scan_workers, 2);
        assert!(db.games().unwrap().is_empty());
        drop(db);
        assert_eq!(
            Database::open(&path)
                .unwrap()
                .settings()
                .unwrap()
                .scan_workers,
            2
        );
    }

    #[test]
    fn detail_tag_delta_preserves_concurrent_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Game [全CG]");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("game.exe"), b"test").unwrap();
        let mut db = Database::open(&tmp.path().join("isolated.db")).unwrap();
        let mut scan = crate::scanner::analyze_directory(&root).unwrap();
        let mut initial = scan.clone();
        initial.folder_tags = None;
        let id = db.register(&[initial]).unwrap().remove(0);
        let base = db.game(&id).unwrap();
        let mut edit: GameEdit =
            serde_json::from_value(serde_json::to_value(&base).unwrap()).unwrap();
        edit.tags = Some(vec![crate::domain::LibraryTag {
            id: "".into(),
            name: "个人".into(),
        }]);
        scan.registered_id = Some(id.clone());
        db.sync_scan_metadata(std::slice::from_ref(&scan)).unwrap();
        let result = db.save_detail(edit, Some(base)).unwrap();
        db.sync_scan_metadata(&[scan]).unwrap();
        assert_eq!(result.tags.len(), 2);
        assert!(result.ignored_folder_tags.is_empty());
        assert_eq!(db.game(&id).unwrap().auto_tag_ids.len(), 1);
    }
}
