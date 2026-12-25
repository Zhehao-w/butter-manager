//! Read only the selected game's launcher and well-known icon locations.
use crate::{
    domain::{Error, Game, Result},
    engine_detection::{bytes, local, CONFIG_LIMIT},
    paths, scanner,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits, RgbaImage};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const SIZE: u32 = 128;
const PNG_LIMIT: usize = 128 * 1024;
const PREFIX: &str = "data:image/png;base64,";
const CUSTOM: &str = "icons";
const CACHE: &str = "caches/icons";

#[derive(serde::Serialize)]
pub struct Icon {
    pub url: String,
    pub source: &'static str,
}
fn icon(png: &[u8], source: &'static str) -> Icon {
    Icon {
        url: format!("{PREFIX}{}", STANDARD.encode(png)),
        source,
    }
}

fn encode(image: RgbaImage) -> Option<Vec<u8>> {
    let mut png = Cursor::new(Vec::new());
    image.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(png.into_inner())
}

fn thumbnail(input: &[u8], format: ImageFormat) -> Option<Vec<u8>> {
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Bmp | ImageFormat::Ico
    ) {
        return None;
    }
    let mut reader = ImageReader::with_format(Cursor::new(input), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    if image.width() == 0 || image.height() == 0 {
        return None;
    }
    let small = image
        .resize(SIZE, SIZE, image::imageops::FilterType::Triangle)
        .into_rgba8();
    let mut canvas = RgbaImage::new(SIZE, SIZE);
    image::imageops::overlay(
        &mut canvas,
        &small,
        ((SIZE - small.width()) / 2).into(),
        ((SIZE - small.height()) / 2).into(),
    );
    encode(canvas)
}

pub fn choose(path: &Path) -> Result<Icon> {
    let invalid = || {
        Error::Validation(
            "请选择有效的 PNG、JPG、BMP 或 ICO 图片，最大 16 MiB，单边不超过 8192 像素。".into(),
        )
    };
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(invalid)?;
    let input = bytes(
        path.parent().ok_or_else(invalid)?,
        name,
        16 * 1024 * 1024,
        false,
    )
    .ok_or_else(invalid)?;
    let png = thumbnail(&input, ImageFormat::from_path(path).map_err(|_| invalid())?)
        .ok_or_else(invalid)?;
    Ok(icon(&png, "custom"))
}

// Only write managed UUID files, never follow a redirected data subdirectory.
fn directory(data: &Path, folder: &str) -> Result<PathBuf> {
    let mut path = data.to_owned();
    for part in folder.split('/') {
        path.push(part);
        if !path.try_exists()? {
            match fs::create_dir(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e.into()),
                _ => {}
            }
        }
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_dir() || scanner::is_link(&meta) {
            return Err(Error::Validation("图标目录不可用".into()));
        }
    }
    Ok(path)
}

fn write(data: &Path, folder: &str, name: &str, contents: &[u8]) -> Result<()> {
    let dir = directory(data, folder)?;
    let tmp = dir.join(format!("{}.tmp", Uuid::new_v4()));
    let mut file = fs::File::create_new(&tmp)?;
    let result = file.write_all(contents);
    drop(file);
    if let Err(e) = result.and_then(|_| fs::rename(&tmp, dir.join(name))) {
        let _ = fs::remove_file(tmp);
        return Err(e.into());
    }
    Ok(())
}

fn remove(data: &Path, folder: &str, name: &str) -> Result<()> {
    if let Some(path) = local(data, &format!("{folder}/{name}")) {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn key(id: &str) -> String {
    Uuid::parse_str(id)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| format!("{:x}", Sha256::digest(id)))
}
pub fn save(data: &Path, id: &str, url: Option<&str>) -> Result<()> {
    let name = format!("{}.png", key(id));
    let Some(url) = url else {
        return remove(data, CUSTOM, &name);
    };
    let png = url
        .strip_prefix(PREFIX)
        .filter(|s| s.len() < PNG_LIMIT * 2)
        .and_then(|s| STANDARD.decode(s).ok())
        .filter(|b| valid_png(b))
        .and_then(|b| thumbnail(&b, ImageFormat::Png))
        .ok_or_else(|| Error::Validation("图标预览无效，请重新选择".into()))?;
    write(data, CUSTOM, &name, &png)
}

pub fn forget(data: &Path, id: &str) {
    let id = key(id);
    let _ = remove(data, CUSTOM, &format!("{id}.png"));
    let _ = remove(data, CACHE, &format!("{id}.bin"));
}

pub fn clear(data: &Path) {
    for (folder, extension) in [(CUSTOM, "png"), (CACHE, "bin")] {
        if let Some(dir) = local(data, folder).and_then(|p| fs::read_dir(p).ok()) {
            for entry in dir.flatten() {
                let path = entry.path();
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                if path.extension().is_some_and(|x| x == extension)
                    && (Uuid::parse_str(stem).is_ok()
                        || (stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit())))
                {
                    let _ = remove(data, folder, &format!("{stem}.{extension}"));
                }
            }
        }
    }
}

fn automatic(data: &Path, game: &Game, id: &str) -> Option<Icon> {
    let root = Path::new(&game.install_path);
    let exe = game
        .game_executable()
        .filter(|_| game.launch_type != "EXTERNAL_PLAYER")
        .and_then(|s| paths::relative_path(s).ok())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")));
    let mut bases = Vec::new();
    if let Some(parent) = exe
        .as_deref()
        .and_then(Path::parent)
        .filter(|p| !p.as_os_str().is_empty())
    {
        bases.push(parent);
    }
    bases.push(Path::new(""));
    let mut candidates = Vec::new();
    let rpg = matches!(game.engine.as_str(), "RPG Maker MV" | "RPG Maker MZ");
    if rpg {
        for base in &bases {
            for sub in ["", "www"] {
                let dir = base.join(sub);
                let manifest = dir.join("package.json");
                if let Some(icon) = manifest
                    .to_str()
                    .and_then(|name| bytes(root, name, CONFIG_LIMIT, false))
                    .and_then(|v| serde_json::from_slice::<serde_json::Value>(&v).ok())
                    .and_then(|p| paths::relative_path(p.pointer("/window/icon")?.as_str()?).ok())
                {
                    candidates.push((dir.join(icon), false));
                }
            }
            for name in ["www/icon/icon.png", "icon/icon.png", "icon.png", "icon.ico"] {
                candidates.push((base.join(name), false));
            }
        }
    }
    // Only the saved EXE may be used as a resource file, never a manifest-provided program.
    if let Some(exe) = &exe {
        candidates.push((exe.clone(), true));
    }
    if !rpg {
        for base in bases {
            for name in ["icon.ico", "icon.png"] {
                candidates.push((base.join(name), false));
            }
        }
    }
    let name = format!("{id}.bin");
    let cache = bytes(data, &format!("{CACHE}/{name}"), PNG_LIMIT, false);
    for (relative, program) in candidates {
        let Some(file) = relative.to_str() else {
            continue;
        };
        let Some(path) = local(root, file) else {
            continue;
        };
        let Ok(meta) = path.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let stamp = Sha256::digest(format!(
            "{}|{}|{}|{}|{}|{:?}",
            game.updated_at,
            game.current_version,
            game.engine,
            path.display(),
            meta.len(),
            meta.modified().ok()
        ));
        let source = if program { "exe" } else { "file" };
        if let Some(cache) = &cache {
            if let Some(png) = cache.strip_prefix(&stamp[..]).filter(|p| valid_png(p)) {
                return Some(icon(png, source));
            }
        }
        let png = if program {
            extract(&path)
        } else {
            ImageFormat::from_path(&path)
                .ok()
                .filter(|f| matches!(f, ImageFormat::Png | ImageFormat::Ico))
                .and_then(|format| {
                    bytes(root, file, 4 * 1024 * 1024, false).and_then(|b| thumbnail(&b, format))
                })
        };
        if let Some(png) = png {
            let _ = write(data, CACHE, &name, &[&stamp[..], &png].concat());
            return Some(icon(&png, source));
        }
    }
    None
}

fn valid_png(png: &[u8]) -> bool {
    png.starts_with(b"\x89PNG\r\n\x1a\n")
        && png.ends_with(b"IEND\xaeB\x60\x82")
        && ImageReader::with_format(Cursor::new(png), ImageFormat::Png)
            .into_dimensions()
            .ok()
            == Some((SIZE, SIZE))
}

pub fn read(data: &Path, game: &Game, default_only: bool) -> Option<Icon> {
    let id = key(&game.id);
    if !default_only {
        if let Some(png) =
            bytes(data, &format!("{CUSTOM}/{id}.png"), PNG_LIMIT, false).filter(|p| valid_png(p))
        {
            return Some(icon(&png, "custom"));
        }
    }
    automatic(data, game, &id)
}

#[cfg(not(windows))]
fn extract(_: &Path) -> Option<Vec<u8>> {
    None
}

#[cfg(windows)]
fn extract(path: &Path) -> Option<Vec<u8>> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::{Graphics::Gdi::*, UI::WindowsAndMessaging::*};
    let wide = path
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    const SIDE: i32 = SIZE as i32;
    let mut handle = null_mut();
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: SIDE,
            biHeight: -SIDE,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    // A top-down 32-bit DIB has exactly SIDE*SIDE*4 bytes. No handle escapes this block.
    unsafe {
        if PrivateExtractIconsW(wide.as_ptr(), 0, SIDE, SIDE, &mut handle, null_mut(), 1, 0) != 1
            || handle.is_null()
        {
            return None;
        }
        let dc = CreateCompatibleDC(null_mut());
        let mut bits = null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        let result = (|| {
            if dc.is_null() || bitmap.is_null() || bits.is_null() {
                return None;
            }
            let old = SelectObject(dc, bitmap);
            if old.is_null() {
                return None;
            }
            // Two mattes recover straight alpha for modern icons and legacy AND masks alike.
            let draw = |color: u8| {
                let len = (SIZE * SIZE * 4) as usize;
                let pixels = bits.cast::<u8>();
                pixels.write_bytes(color, len);
                if DrawIconEx(dc, 0, 0, handle, SIDE, SIDE, 0, null_mut(), DI_NORMAL) == 0
                    || GdiFlush() == 0
                {
                    return None;
                }
                Some(std::slice::from_raw_parts(pixels, len).to_vec())
            };
            let pair = draw(0).zip(draw(255));
            SelectObject(dc, old);
            pair
        })();
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !dc.is_null() {
            DeleteDC(dc);
        }
        DestroyIcon(handle);
        let (mut black, white) = result?;
        for (p, q) in black
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(white.as_chunks::<4>().0)
        {
            let a = 255 - q[1].saturating_sub(p[1]);
            p.swap(0, 2);
            p[3] = a;
            if a > 0 {
                for channel in &mut p[..3] {
                    *channel = ((u32::from(*channel) * 255) / u32::from(a)).min(255) as u8;
                }
            }
        }
        encode(RgbaImage::from_raw(SIZE, SIZE, black)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::maintenance::tests::fixture_game;
    use image::Rgba;

    #[test]
    fn manifest_before_standard_icon_then_custom_across_moves_and_reset() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("游戏");
        let data = tmp.path().join("data");
        fs::create_dir(&data).unwrap();
        let base = root.join("包装/www");
        fs::create_dir_all(base.join("icon")).unwrap();
        let mut game = fixture_game(&root);
        game.id = Uuid::new_v4().to_string();
        game.engine = "RPG Maker MV".into();
        game.launch_type = "MTOOL".into();
        game.mtool_target_exe = Some("包装/Game.exe".into());
        let picture = |n| encode(RgbaImage::from_pixel(32, 16, Rgba([n, 10, 20, 255]))).unwrap();
        fs::write(base.join("icon/icon.png"), picture(10)).unwrap();
        fs::write(base.join("logo.png"), picture(30)).unwrap();
        let manifest = base.join("package.json");
        fs::write(&manifest, r#"{"window":{"icon":"logo.png"}}"#).unwrap();
        let original = read(&data, &game, false).unwrap();
        let png = STANDARD
            .decode(original.url.strip_prefix(PREFIX).unwrap())
            .unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), (SIZE, SIZE));
        assert_eq!(image.get_pixel(0, 0)[3], 0);
        assert_eq!(original.url, choose(&base.join("logo.png")).unwrap().url);
        assert_eq!(read(&data, &game, false).unwrap().url, original.url);
        fs::write(&manifest, r#"{"window":{"icon":"../../../escape.png"}}"#).unwrap();
        fs::write(tmp.path().join("escape.png"), picture(50)).unwrap();
        let default = read(&data, &game, false).unwrap();
        assert_eq!(
            default.url,
            choose(&base.join("icon/icon.png")).unwrap().url
        );
        fs::write(base.join("icon/icon.png"), picture(60)).unwrap();
        game.current_version = "v2".into();
        assert_ne!(read(&data, &game, false).unwrap().url, default.url);
        fs::write(base.join("icon/icon.png"), picture(10)).unwrap();
        game.current_version = "Final".into();
        save(&data, &game.id, Some(&original.url)).unwrap();
        let moved = tmp.path().join("新目录");
        fs::rename(root, &moved).unwrap();
        game.install_path = moved.display().to_string();
        assert!(save(&data, &game.id, Some("bad data")).is_err());
        assert_eq!(read(&data, &game, false).unwrap().url, original.url);
        assert_eq!(read(&data, &game, true).unwrap().url, default.url);
        save(&data, &game.id, None).unwrap();
        assert_eq!(read(&data, &game, false).unwrap().url, default.url);
        forget(&data, &game.id);
        assert_eq!(fs::read_dir(data.join(CACHE)).unwrap().count(), 0);
    }

    #[test]
    fn clear_only_managed_icons_and_reject_linked_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let game = fixture_game(data);
        let custom = choose(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("icons/icon.png")
                .as_path(),
        )
        .unwrap();
        save(data, &game.id, Some(&custom.url)).unwrap();
        let unrelated = data.join("icons/other.png");
        fs::write(&unrelated, b"other").unwrap();
        clear(data);
        assert!(unrelated.exists());
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("icons/icon.png"),
            data.join("icon.png"),
        )
        .unwrap();
        assert!(read(data, &game, false).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn native_extraction_renders_transparency() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("透明.ico");
        let mut image = RgbaImage::new(SIZE, SIZE);
        image.put_pixel(64, 64, Rgba([255, 0, 0, 255]));
        image.save(&path).unwrap();
        let result = image::load_from_memory(&extract(&path).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(result.get_pixel(64, 64).0, [255, 0, 0, 255]);
        assert_eq!(result.get_pixel(0, 0)[3], 0);
    }
}
