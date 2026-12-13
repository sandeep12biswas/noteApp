//! Page export to Markdown (issue #34) — the part that touches the disk,
//! shared by both shells (flownote-electron's sidecar `export_markdown`,
//! flownote-tauri's `export_markdown` command). The frontend builds the
//! Markdown itself (packages/frontend/src/lib/exportMarkdown.ts); this writes
//! it, and puts the files it links to in a folder next to it: attachments
//! copied from FlowNote's own store by id, and inline files (the drawing)
//! decoded from base64.

use crate::store;
use base64::Engine;
use rusqlite::Connection;
use serde_json::Value;
use std::path::Path;

/// One file to put in the export's files folder.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportFile {
    /// The name inside the files folder.
    pub name: String,
    /// Copy this attachment's file…
    pub attachment_id: Option<String>,
    /// …or write these bytes.
    pub data_base64: Option<String>,
}

/// A single path component that is safe to create inside the chosen folder:
/// not empty, no separators, not `.`/`..` — the frontend already makes names
/// safe, so anything else is refused rather than silently renamed.
fn checked_component<'a>(name: &'a str, what: &str) -> Result<&'a str, String> {
    if name.trim().is_empty() || store::sanitize_file_name(name) != name || name == "." || name == ".." {
        return Err(format!("invalid {what} name `{name}`"));
    }
    Ok(name)
}

/// A readable message for a failed write, e.g. "Couldn't write /x/a.md: Permission denied (os error 13)".
fn write_error(path: &Path, err: std::io::Error) -> String {
    format!("Couldn't write {}: {err}", path.display())
}

/// Writes `markdown` to `md_path` and `files` into `<folder of md_path>/<files_dir>/`
/// (created only when there are files). An attachment that no longer exists
/// is skipped — its link in the Markdown is then broken, but the rest of the
/// page still exports. Returns the names of any files skipped that way.
pub fn write_markdown_export(
    conn: &Connection,
    md_path: &Path,
    markdown: &str,
    files_dir: &str,
    files: &[ExportFile],
) -> Result<Vec<String>, String> {
    let mut skipped = Vec::new();
    if !files.is_empty() {
        let dir = md_path
            .parent()
            .ok_or_else(|| format!("{} has no parent folder", md_path.display()))?
            .join(checked_component(files_dir, "folder")?);
        std::fs::create_dir_all(&dir).map_err(|e| write_error(&dir, e))?;
        for file in files {
            let target = dir.join(checked_component(&file.name, "file")?);
            if let Some(id) = &file.attachment_id {
                let source = store::get_attachment(conn, id)?
                    .and_then(|a| a.get("path").and_then(Value::as_str).map(str::to_owned));
                match source {
                    Some(source) if Path::new(&source).is_file() => {
                        std::fs::copy(&source, &target).map_err(|e| write_error(&target, e))?;
                    }
                    _ => skipped.push(file.name.clone()),
                }
            } else if let Some(data) = &file.data_base64 {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|e| format!("invalid data for {}: {e}", file.name))?;
                std::fs::write(&target, bytes).map_err(|e| write_error(&target, e))?;
            } else {
                return Err(format!("export file `{}` has neither an attachment nor data", file.name));
            }
        }
    }
    std::fs::write(md_path, markdown).map_err(|e| write_error(md_path, e))?;
    Ok(skipped)
}

/// The sidecar's JSON form: `{ path, markdown, filesDir, files: [{ name, attachmentId?, dataBase64? }] }`.
pub fn export_markdown(conn: &Connection, params: &Value) -> Result<Vec<String>, String> {
    let path = params.get("path").and_then(Value::as_str).ok_or("export_markdown requires `path`")?;
    let markdown = params.get("markdown").and_then(Value::as_str).ok_or("export_markdown requires `markdown`")?;
    let files_dir = params.get("filesDir").and_then(Value::as_str).unwrap_or("");
    let files = parse_files(params.get("files"))?;
    write_markdown_export(conn, Path::new(path), markdown, files_dir, &files)
}

/// Parses the `files` array; absent means none.
pub fn parse_files(value: Option<&Value>) -> Result<Vec<ExportFile>, String> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let items = value.as_array().ok_or("`files` must be an array")?;
    items
        .iter()
        .map(|item| {
            let text = |key: &str| item.get(key).and_then(Value::as_str).map(str::to_owned);
            Ok(ExportFile {
                name: text("name").ok_or("each export file needs a `name`")?,
                attachment_id: text("attachmentId"),
                data_base64: text("dataBase64"),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{save_attachment, save_folder, save_page, save_segment};
    use serde_json::json;

    /// An on-disk database (attachments live next to it) in a fresh temp folder, plus an export folder.
    fn setup(name: &str) -> (Connection, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("flownote-export-{name}-{}-{}", std::process::id(), store::now_ms()));
        std::fs::create_dir_all(dir.join("out")).unwrap();
        let mut conn = Connection::open(dir.join("db.sqlite3")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::migrations::run(&mut conn).unwrap();
        save_folder(&conn, &json!({ "id": "f1", "name": "Notes" })).unwrap();
        save_page(&conn, &json!({ "id": "p1", "folderId": "f1", "title": "Page" })).unwrap();
        save_segment(&conn, &json!({ "id": "s1", "pageId": "p1", "x": 0, "y": 0, "w": 100, "h": 40,
            "content": { "type": "doc", "content": [{ "type": "paragraph" }] } }))
        .unwrap();
        (conn, dir)
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn writes_the_markdown_and_copies_attachments_and_inline_files_next_to_it() {
        let (conn, dir) = setup("ok");
        save_attachment(&conn, &json!({ "id": "a1", "segmentId": "s1", "fileName": "cat.png", "mimeType": "image/png", "dataBase64": b64(b"PNGDATA") })).unwrap();
        let md = dir.join("out").join("My page.md");
        let files = vec![
            ExportFile { name: "cat.png".into(), attachment_id: Some("a1".into()), data_base64: None },
            ExportFile { name: "drawing.png".into(), attachment_id: None, data_base64: Some(b64(b"INK")) },
        ];
        let skipped = write_markdown_export(&conn, &md, "# My page\n", "My page_files", &files).unwrap();
        assert!(skipped.is_empty());
        assert_eq!(std::fs::read_to_string(&md).unwrap(), "# My page\n");
        assert_eq!(std::fs::read(dir.join("out/My page_files/cat.png")).unwrap(), b"PNGDATA");
        assert_eq!(std::fs::read(dir.join("out/My page_files/drawing.png")).unwrap(), b"INK");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn no_files_means_no_files_folder() {
        let (conn, dir) = setup("nofiles");
        let md = dir.join("out").join("p.md");
        write_markdown_export(&conn, &md, "# p\n", "p_files", &[]).unwrap();
        assert!(md.is_file());
        assert!(!dir.join("out/p_files").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_attachment_is_skipped_and_reported() {
        let (conn, dir) = setup("missing");
        let md = dir.join("out").join("p.md");
        let files = vec![ExportFile { name: "gone.png".into(), attachment_id: Some("nope".into()), data_base64: None }];
        assert_eq!(write_markdown_export(&conn, &md, "x", "p_files", &files).unwrap(), vec!["gone.png".to_string()]);
        assert!(md.is_file());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn refuses_names_that_would_escape_the_files_folder() {
        let (conn, dir) = setup("escape");
        let md = dir.join("out").join("p.md");
        let inline = |name: &str| vec![ExportFile { name: name.into(), attachment_id: None, data_base64: Some(b64(b"x")) }];
        for bad in ["../evil.txt", "a/b.txt", "..", ""] {
            assert!(write_markdown_export(&conn, &md, "x", "p_files", &inline(bad)).is_err(), "accepted file name {bad:?}");
        }
        assert!(write_markdown_export(&conn, &md, "x", "../out2", &inline("ok.txt")).is_err());
        assert!(!dir.join("out2").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_folder_that_cannot_be_written_gives_a_readable_error() {
        let (conn, dir) = setup("readonly");
        // A path whose parent is a file, so writing fails on every OS.
        std::fs::write(dir.join("out/blocker"), "").unwrap();
        let md = dir.join("out/blocker/p.md");
        let err = write_markdown_export(&conn, &md, "x", "p_files", &[]).unwrap_err();
        assert!(err.starts_with("Couldn't write "), "{err}");
        assert!(err.contains("p.md"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parses_the_sidecar_request() {
        let (conn, dir) = setup("json");
        let md = dir.join("out/j.md");
        let skipped = export_markdown(
            &conn,
            &json!({ "path": md.to_str().unwrap(), "markdown": "# j\n", "filesDir": "j_files",
                     "files": [{ "name": "d.png", "dataBase64": b64(b"D") }] }),
        )
        .unwrap();
        assert!(skipped.is_empty());
        assert_eq!(std::fs::read(dir.join("out/j_files/d.png")).unwrap(), b"D");
        assert!(export_markdown(&conn, &json!({ "markdown": "x" })).unwrap_err().contains("`path`"));
        assert!(parse_files(Some(&json!([{ "attachmentId": "a" }]))).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }
}
