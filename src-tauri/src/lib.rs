pub mod appearance;
pub mod association;
pub mod data_directory;
pub mod db;
pub mod deletion;
pub mod domain;
mod engine_detection;
pub mod external_player;
mod folder_tags;
pub mod game_icons;
pub mod import_duplicate;
pub mod import_sources;
pub mod importer;
pub mod jobs;
pub mod launch_arguments;
pub mod launcher;
pub mod library_duplicates;
pub mod library_relocation;
pub mod maintenance;
pub mod mtool;
mod mtool_translation;
pub mod paths;
#[cfg(windows)]
mod recycle_windows;
pub mod registration;
pub mod runtime;
pub mod save_detection;
pub mod save_discovery;
pub mod save_editor;
pub mod save_watch;
pub mod scanner;
pub mod version;
mod window_placement;

#[cfg(feature = "desktop")]
mod commands;

#[cfg(feature = "desktop")]
pub use commands::run;
