//! Presentation metadata only. Keep the original folder for version and association evidence.
use crate::paths::normalize_alias;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FolderTags {
    pub title: String,
    pub tags: Vec<String>,
}

impl FolderTags {
    pub fn missing_keys(&self, game: Option<&crate::domain::Game>) -> Vec<String> {
        self.tags
            .iter()
            .map(|name| normalize_alias(name))
            .filter(|key| !game.is_some_and(|g| g.ignored_folder_tags.contains(key)))
            .collect()
    }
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

// Consume a whole label or a sequence of known labels, never a substring of a title.
fn labels(text: &str) -> Option<Vec<String>> {
    let key = normalize_alias(text);
    let mut rest = key.as_str();
    let mut tags = Vec::new();
    while !rest.is_empty() {
        let Some(marker) = [
            "全回想解锁",
            "全回想存档",
            "全cg存档",
            "全cg解锁",
            "全回想",
            "全cg",
            "后日谈",
            "後日談",
            "无码",
            "無碼",
            "无碼",
            "無码",
            "去码",
            "去碼",
            "步兵",
            "骑兵",
            "無修",
            "无修",
            "dlc",
            "官方中文",
            "简体中文",
            "繁体中文",
            "汉化",
            "漢化",
            "官中",
            "ai汉化",
            "ai翻译",
            "机翻",
            "精翻",
            "动态",
            "完结",
        ]
        .into_iter()
        .find(|word| rest.starts_with(word)) else {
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
        let name = match marker {
            "全cg" => "全CG",
            "全cg存档" => "全CG存档",
            "全cg解锁" => "全CG解锁",
            "dlc" => "DLC",
            "ai汉化" => "AI汉化",
            "ai翻译" => "AI翻译",
            "後日談" => "后日谈",
            "無碼" | "无碼" | "無码" => "无码",
            "去碼" => "去码",
            "無修" => "无修",
            "漢化" => "汉化",
            _ => marker,
        };
        let mut tag = name.to_owned();
        if let Some(tail) = rest
            .strip_prefix("补丁")
            .or_else(|| rest.strip_prefix("補丁"))
        {
            tag.push_str("补丁");
            rest = tail;
        }
        rest = rest.strip_prefix('版').unwrap_or(rest);
        tags.push(tag);
    }
    (!tags.is_empty()).then_some(tags)
}

// Keep a version inside a label group. If any other text is unknown, keep the group intact.
fn group(text: &str) -> Option<(Vec<String>, &str)> {
    let mut tags = Vec::new();
    let mut version = "";
    for word in text.split(separator).filter(|s| !s.is_empty()) {
        if let Some(names) = labels(word) {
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

pub fn extract(folder: &str) -> Option<FolderTags> {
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
                group(&token[first.len_utf8()..end]),
            )
        } else {
            let end = token
                .find(|c| separator(c) || closing(c).is_some())
                .unwrap_or(token.len());
            let word = &token[..end];
            // A release number also provides a boundary, e.g. 游戏V2.00DLC.
            let found = labels(word).map(|tags| (tags, "")).or_else(|| {
                let version = crate::version::simple_version(word)?;
                let (prefix, suffix) = word.split_once(&version)?;
                Some((labels(suffix)?, &word[..prefix.len() + version.len()]))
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

#[cfg(test)]
mod tests {
    use super::*;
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
