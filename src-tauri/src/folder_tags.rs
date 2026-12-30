//! Presentation metadata only. Keep the original folder for version and association evidence.
use crate::paths::normalize_alias;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FolderTags {
    pub title: String,
    pub tags: Vec<String>,
}

impl FolderTags {
    pub fn missing(&self, game: &crate::domain::Game) -> Vec<String> {
        let current: std::collections::HashSet<_> = game
            .tags
            .iter()
            .map(|old| normalize_alias(&old.name))
            .collect();
        self.tags
            .iter()
            .filter(|name| {
                let key = normalize_alias(name);
                !current.contains(&key) && !game.ignored_folder_tags.contains(&key)
            })
            .cloned()
            .collect()
    }
}

fn separator(c: char) -> bool {
    c.is_whitespace() || "+＋_-,，、&＆;；·".contains(c)
}

fn closing(c: char) -> Option<char> {
    Some(match c {
        '[' => ']',
        '【' => '】',
        '(' => ')',
        '（' => '）',
        '{' => '}',
        '［' => '］',
        _ => return None,
    })
}

// Each row starts with the display name, followed by any accepted aliases.
#[derive(Clone)]
pub(crate) struct Keywords(Vec<(String, String)>);

pub(crate) fn builtins() -> &'static Keywords {
    static WORDS: std::sync::OnceLock<Keywords> = std::sync::OnceLock::new();
    WORDS.get_or_init(|| {
        let rows: Vec<Vec<&str>> =
            serde_json::from_str(include_str!("folder_tag_keywords.json")).unwrap();
        let mut words = Vec::new();
        for row in rows {
            for alias in &row {
                words.push((normalize_alias(alias), row[0].to_owned()));
            }
        }
        words.sort_by_key(|(key, _)| std::cmp::Reverse(key.len()));
        Keywords(words)
    })
}

pub(crate) fn validate(words: &[String]) -> crate::domain::Result<Vec<String>> {
    let mut seen: std::collections::HashSet<_> =
        builtins().0.iter().map(|(key, _)| key.clone()).collect();
    let mut result = Vec::new();
    for word in words {
        let (name, key) = crate::db::tag_name(word)?;
        if name
            .chars()
            .any(|c| separator(c) || closing(c).is_some() || "]】)）}］".contains(c))
        {
            return Err(crate::domain::Error::Validation(
                "关键词不能包含分隔符或括号".into(),
            ));
        }
        if seen.insert(key) {
            result.push(name.to_owned());
        }
    }
    Ok(result)
}

impl Keywords {
    pub(crate) fn new(custom: &[String]) -> Self {
        let mut words = builtins().clone();
        words.0.extend(
            custom
                .iter()
                .filter(|name| !name.trim().is_empty())
                .map(|name| (normalize_alias(name), name.clone())),
        );
        words.0.sort_by_key(|(key, _)| std::cmp::Reverse(key.len()));
        words
    }

    // Consume a whole label or a sequence of known labels, never a substring of a title.
    fn labels(&self, text: &str) -> Option<Vec<String>> {
        let key = normalize_alias(text);
        let mut rest = key.as_str();
        let mut tags = Vec::new();
        while !rest.is_empty() {
            let Some((marker, name)) = self.0.iter().find(|(word, _)| rest.starts_with(word))
            else {
                // Unknown patch names need a clear boundary and a short descriptive prefix.
                let prefix = text
                    .strip_suffix("补丁")
                    .or_else(|| text.strip_suffix("補丁"))?;
                if prefix.is_empty()
                    || prefix.chars().count() > 8
                    || !prefix.chars().all(char::is_alphabetic)
                {
                    return None;
                }
                return Some(vec![format!("{prefix}补丁")]);
            };
            rest = &rest[marker.len()..];
            let mut tag = name.to_owned();
            if let Some(tail) = rest
                .strip_prefix("补丁")
                .or_else(|| rest.strip_prefix("補丁"))
            {
                tag.push_str("补丁");
                rest = tail;
            }
            if tag.chars().count() > 40 {
                return None;
            }
            rest = rest.strip_prefix('版').unwrap_or(rest);
            tags.push(tag);
        }
        (!tags.is_empty()).then_some(tags)
    }

    // Keep a version inside a label group. If any other text is unknown, keep the group intact.
    fn group<'a>(&self, text: &'a str) -> Option<(Vec<String>, &'a str)> {
        let mut tags = Vec::new();
        let mut version = "";
        for word in text.split(separator).filter(|s| !s.is_empty()) {
            if let Some(names) = self.labels(word) {
                tags.extend(names);
            } else if version.is_empty()
                && crate::version::simple_version(word).as_deref() == Some(word)
            {
                version = word;
            } else {
                return None;
            }
        }
        (!tags.is_empty()).then_some((tags, version))
    }

    pub(crate) fn extract(&self, folder: &str) -> Option<FolderTags> {
        let mut tags = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut title = String::new();
        let mut rest = folder;
        let mut removed = false;
        while !rest.is_empty() {
            let token = rest.trim_start_matches(separator);
            let gap = &rest[..rest.len() - token.len()];
            let Some(first) = token.chars().next() else {
                if !removed {
                    title.push_str(gap);
                }
                break;
            };
            let (piece, found) = if let Some(close) = closing(first) {
                let Some(end) = token.find(close) else {
                    title.push_str(rest);
                    break;
                };
                (
                    &token[..end + close.len_utf8()],
                    self.group(&token[first.len_utf8()..end]),
                )
            } else {
                let end = token
                    .find(|c| separator(c) || closing(c).is_some())
                    .unwrap_or(token.len());
                let word = &token[..end];
                // A release number also provides a boundary, e.g. 游戏V2.00DLC.
                let found = self.labels(word).map(|tags| (tags, "")).or_else(|| {
                    let version = crate::version::simple_version(word)?;
                    let (prefix, suffix) = word.split_once(&version)?;
                    Some((self.labels(suffix)?, &word[..prefix.len() + version.len()]))
                });
                (word, found)
            };
            rest = &token[piece.len()..];
            let keep = found.as_ref().map_or(piece, |(_, keep)| *keep);
            if !keep.is_empty() {
                let separate =
                    removed || (found.is_some() && gap.is_empty() && closing(first).is_some());
                if !separate {
                    title.push_str(gap);
                } else if !title.is_empty() {
                    title.push(' ');
                }
                title.push_str(keep);
            }
            removed = found.is_some();
            if let Some((names, _)) = found {
                for name in names {
                    if seen.insert(normalize_alias(&name)) {
                        tags.push(name);
                    }
                }
            }
        }
        let title = title.trim();
        if tags.is_empty()
            || tags.len() > 32
            || crate::version::simple_version(title).as_deref() == Some(title)
            || !title.chars().any(char::is_alphanumeric)
            || title
                .trim_matches(|c: char| c.is_ascii_digit() || "Vv. _-[]【】()（）".contains(c))
                .is_empty()
        {
            return None;
        }
        Some(FolderTags {
            title: title.to_owned(),
            tags,
        })
    }
}

pub fn extract(folder: &str) -> Option<FolderTags> {
    builtins().extract(folder)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn merges_custom_words_without_changing_builtins_or_title_boundaries() {
        let custom = validate(&[
            "全语音".into(),
            "全语音版".into(),
            "Live2D".into(),
            "ＬＩＶＥ２Ｄ".into(),
            "無碼".into(),
            "dlc".into(),
        ])
        .unwrap();
        assert_eq!(custom, ["全语音", "全语音版", "Live2D"]);
        let words = Keywords::new(&custom);
        let found = words
            .extract("星空【v1.2+全语音版动态+live2d】_DLC")
            .unwrap();
        assert_eq!(found.title, "星空 v1.2");
        assert_eq!(found.tags, ["全语音版", "动态", "Live2D", "DLC"]);
        assert!(words.extract("全语音的故事 [未知+Live2D]").is_none());
        assert!(extract("星空【全语音】").is_none());
    }

    #[test]
    fn extracts_complete_package_labels_and_preserves_version_and_title() {
        for (folder, title, tags) in [
            (
                "【无码+步兵补丁】月光花园 v1.20 [全CG 全回想] + DLC",
                "月光花园 v1.20",
                vec!["无码", "步兵补丁", "全CG", "全回想", "DLC"],
            ),
            (
                "星空【v1.25+全CG+无码】",
                "星空 v1.25",
                vec!["全CG", "无码"],
            ),
            (
                "【DLC】月光花园 v1.2【全CG】",
                "月光花园 v1.2",
                vec!["DLC", "全CG"],
            ),
            (
                "游戏V2.00DLC+后日谈（去码补丁）",
                "游戏V2.00",
                vec!["DLC", "后日谈", "去码补丁"],
            ),
            (
                "[社团名] 标题 2 - v1.2.3【官中动态步兵版】_全ｃｇ+全CG",
                "[社团名] 标题 2 - v1.2.3",
                vec!["官中", "动态", "步兵", "全CG"],
            ),
            (
                "游戏名 [高清补丁] + 去码 + dlc",
                "游戏名",
                vec!["高清补丁", "去码", "DLC"],
            ),
            (
                "月光花园【无碼】v1.0 [汉化补丁]",
                "月光花园 v1.0",
                vec!["无码", "汉化补丁"],
            ),
        ] {
            let found = extract(folder).unwrap_or_else(|| panic!("{folder}"));
            assert_eq!(found.title, title, "{folder}");
            assert_eq!(found.tags, tags, "{folder}");
        }
        for title in [
            "步兵的故事",
            "游戏 DLC2 v1.23",
            "我的后日谈",
            "DLCQuest v1.0",
            "[DLC2] 原作",
            "[全CG攻略] 标题",
            "去码补丁",
            "[无码] v1.2",
            "少女与步兵",
            "[未知+去码] 游戏",
            "游戏【DLC",
        ] {
            assert!(extract(title).is_none(), "{title}");
        }
    }
}
