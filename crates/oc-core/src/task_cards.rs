//! Read-only profile task cards. A scan holds one file-budget lease through parsing
//! and closes all descriptors before handing the snapshot to the desktop.
use std::{
    ffi::{CStr, CString, OsString},
    fs::{File, OpenOptions},
    io::Read,
    os::{fd::{AsRawFd, FromRawFd, IntoRawFd}, unix::{ffi::{OsStrExt, OsStringExt}, fs::OpenOptionsExt}},
    path::Path,
};
use serde::{Serialize, de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor}};
use serde_json::{Map, Number, Value};
use tokio_util::sync::CancellationToken;
use crate::{error::{Error, Result, check_cancel}, io::{BoundedIo, FileIdentity, merge_close}};

const MAX_ENTRIES: usize = 512;
const MAX_PROJECT_ENTRIES: usize = 16_384;
const MAX_CARD_BYTES: usize = 256 * 1024;
const MAX_READ_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_CARD_NODES: usize = 16_384;
const MAX_TOTAL_NODES: usize = 65_536;
const MAX_DEPTH: usize = 32;
const SCAN_RESERVATION: usize = 12 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct TaskCardIssue { pub file: String, pub message: String }

#[derive(Debug, Serialize)]
pub struct TaskCardList {
    pub directory: String,
    #[serde(rename = "projectPath", skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    pub directories: Vec<String>,
    pub cards: Vec<String>,
    pub issues: Vec<TaskCardIssue>,
    pub truncated: bool,
}
impl TaskCardList {
    fn issue(&mut self, file: impl Into<String>, message: impl Into<String>) {
        self.issues.push(TaskCardIssue { file: file.into(), message: message.into() });
    }
    fn limit(&mut self, file: impl Into<String>, message: impl Into<String>) {
        self.truncated = true;
        self.issue(file, message);
    }
}

pub async fn list(io: &BoundedIo, profile: &Path, project_path: Option<String>, cancel: &CancellationToken) -> Result<TaskCardList> {
    let profile = profile.to_owned();
    io.with_file_budget("task-cards", SCAN_RESERVATION, cancel, move |cancel| async move {
        tokio::task::spawn_blocking(move || read_list(&profile, project_path, &cancel)).await
            .map_err(|_| Error::new("OC_RESOURCE_CLOSE", "Task card reader exited before cleanup was confirmed"))?
    }).await
}

fn last(operation: &str) -> Error { Error::io(operation, std::io::Error::last_os_error()) }
fn close_fd(fd: i32) -> Result<()> {
    if unsafe { libc::close(fd) } == 0 { Ok(()) } else { Err(Error::cleanup("task card descriptor", last("close"))) }
}
fn close(file: File) -> Result<()> { close_fd(file.into_raw_fd()) }
fn open_at(dir: &File, name: &CStr, flags: i32) -> Result<File> {
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | flags) };
    if fd < 0 { Err(last("task card entry open")) } else { Ok(unsafe { File::from_raw_fd(fd) }) }
}

// The directory descriptor is anchored for the complete scan; file opens are
// relative to it, even when a writer atomically replaces a card or directory.
fn read_list(profile: &Path, project_path: Option<String>, cancel: &CancellationToken) -> Result<TaskCardList> {
    check_cancel(cancel)?;
    let directory = profile.join("task-cards");
    let mut result = TaskCardList {
        directory: directory.to_string_lossy().into_owned(),
        project_path: None,
        directories: Vec::new(), cards: Vec::new(), issues: Vec::new(), truncated: false,
    };
    let mut budget = ScanBudget {
        remaining: MAX_READ_BYTES, output: 2, nodes: 0, entries: MAX_ENTRIES,
        visited: 0, project_truncated: false, full: false, ids: std::collections::HashSet::new(),
    };
    let parent = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(profile).map_err(|e| Error::io("task card profile open", e))?;
    let opened = open_at(&parent, c"task-cards", libc::O_DIRECTORY);
    let opened = merge_close(opened, close(parent));
    match opened {
        Ok(dir) => merge_close(read_cards(&dir, None, &mut result, &mut budget, cancel), close(dir))?,
        Err(error) if error.code == "ENOENT" => (),
        Err(error) => return Err(error),
    }
    if let Some(path) = project_path.filter(|path| !path.trim().is_empty()) {
        let root = Path::new(&path);
        let scan = if root.is_absolute() && path.len() <= libc::PATH_MAX as usize {
            OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(root).map_err(|e| Error::io("task card project open", e))
                .and_then(|dir| {
                    let scan = if root == directory {
                        result.directories.push(directory.to_string_lossy().into_owned());
                        Ok(())
                    } else {
                        discover(&dir, root, 0, &mut result, &mut budget, cancel)
                    };
                    merge_close(scan, close(dir))
                })
        } else { Err(Error::invalid("absolute project path")) };
        if let Err(error) = scan {
            if error.is_cleanup() || error.is_cancelled() { return Err(error); }
            result.issue(&path, error.message);
        }
        result.project_path = Some(path);
    }
    check_cancel(cancel)?;
    Ok(result)
}

struct ScanBudget {
    remaining: usize,
    output: usize,
    nodes: usize,
    entries: usize,
    visited: usize,
    project_truncated: bool,
    full: bool,
    ids: std::collections::HashSet<String>,
}

fn discover(dir: &File, path: &Path, depth: usize, result: &mut TaskCardList, budget: &mut ScanBudget, cancel: &CancellationToken) -> Result<()> {
    check_cancel(cancel)?;
    let is_card_directory = match path.file_name().and_then(|name| name.to_str()) {
        Some("oc-task-cards" | ".oc-task-cards") => true,
        Some("task-cards") => depth == 0,
        _ => false,
    };
    if is_card_directory {
        result.directories.push(path.to_string_lossy().into_owned());
        return if budget.full { Ok(()) } else { read_cards(dir, Some(path), result, budget, cancel) };
    }
    let (children, truncated) = names(dir, cancel, &mut budget.visited, MAX_PROJECT_ENTRIES, true)?;
    if truncated && !budget.project_truncated {
        budget.project_truncated = true;
        result.limit(path.to_string_lossy(), "Project scan entry limit reached");
    }
    for child in children {
        check_cancel(cancel)?;
        if depth == 0 && child == "output" { continue; }
        let child_path = path.join(&child);
        if depth >= MAX_DEPTH || child_path.as_os_str().len() > libc::PATH_MAX as usize {
            result.limit(path.to_string_lossy(), "Project scan depth or path limit reached");
            break;
        }
        let name = CString::new(child.into_vec()).map_err(|_| Error::invalid("project directory"))?;
        if result.directories.len() + result.issues.len() >= MAX_ENTRIES {
            result.limit(path.to_string_lossy(), "Project directory and issue limit reached");
            break;
        }
        let scan = open_at(dir, &name, libc::O_DIRECTORY).and_then(|child_dir| {
            merge_close(discover(&child_dir, &child_path, depth + 1, result, budget, cancel), close(child_dir))
        });
        if let Err(error) = scan {
            if error.is_cleanup() || error.is_cancelled() { return Err(error); }
            result.issue(child_path.to_string_lossy(), error.message);
        }
        if budget.project_truncated && !truncated { break; }
    }
    Ok(())
}

fn read_cards(dir: &File, source: Option<&Path>, result: &mut TaskCardList, budget: &mut ScanBudget, cancel: &CancellationToken) -> Result<()> {
        let mut count = 0;
        let (names, truncated) = names(dir, cancel, &mut count, budget.entries, false)?;
        budget.entries -= count;
        if truncated {
            result.limit(source.unwrap_or(Path::new("task-cards")).to_string_lossy(), format!("Directory exceeds {MAX_ENTRIES} entries across sources"));
            budget.full = true;
        }
        for name in names {
            check_cancel(cancel)?;
            let filename = match source {
                Some(path) => path.join(&name).to_string_lossy().into_owned(),
                None => name.to_string_lossy().into_owned(),
            };
            let Some(stem) = Path::new(&name).file_stem().and_then(|stem| stem.to_str()).filter(|stem| valid_id(stem)) else {
                result.issue(filename, "Invalid task card filename; expected a valid ID followed by .json");
                continue;
            };
            let card = match read_card(dir, &name, &mut budget.remaining, cancel) {
                Ok(card) => card,
                Err(error) if error.is_cancelled() || error.is_cleanup() => return Err(error),
                Err(error) if error.code == "OC_TASK_CARD_READ_LIMIT" => { result.limit(filename, error.message); budget.full = true; break; },
                Err(error) => {
                    if error.code == "OC_COLLECTION_LIMIT" { result.limit(filename, error.message); }
                    else { result.issue(filename, error.message); }
                    continue;
                },
            };
            let card_nodes = match parse(&card).and_then(|(value, nodes)| {
                validate(&value, stem)?;
                Ok(nodes)
            }) {
                Ok(nodes) => nodes,
                Err(error) => { result.issue(filename, error.message); continue; },
            };
            // Send the entire validated document as text so IPC preserves whitespace
            // and the original spelling of numbers.
            let text = String::from_utf8(card).map_err(|_| Error::invalid("task card UTF-8"))?;
            let encoded = encoded_string_len(&text) + usize::from(!result.cards.is_empty());
            if budget.nodes + card_nodes > MAX_TOTAL_NODES || budget.output + encoded > MAX_OUTPUT_BYTES {
                budget.full = true;
                result.limit(filename, "Task card list exceeds its combined response budget");
                break;
            }
            if !budget.ids.insert(stem.to_owned()) {
                result.issue(filename, "Duplicate task ID; the first valid card was retained");
                continue;
            }
            budget.nodes += card_nodes;
            budget.output += encoded;
            result.cards.push(text);
        }
        check_cancel(cancel)
}

// Count the bytes written by serde_json's compact string encoder without allocating the encoding.
fn encoded_string_len(text: &str) -> usize {
    2 + text.bytes().map(|byte| match byte {
        b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
        0x00..=0x1f => 6,
        _ => 1,
    }).sum::<usize>()
}

fn names(dir: &File, cancel: &CancellationToken, count: &mut usize, limit: usize, directories: bool) -> Result<(Vec<OsString>, bool)> {
    let fd = dir.try_clone().map_err(|e| Error::io("task card directory clone", e))?.into_raw_fd();
    let raw = unsafe { libc::fdopendir(fd) };
    if raw.is_null() { return merge_close(Err(last("task card directory enumerate")), close_fd(fd)); }
    let read = (|| {
        let mut names = Vec::new();
        let truncated = loop {
            check_cancel(cancel)?;
            unsafe { *libc::__error() = 0; }
            let entry = unsafe { libc::readdir(raw) };
            if entry.is_null() {
                if unsafe { *libc::__error() } != 0 { return Err(last("task card directory read")); }
                break false;
            }
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
            if name == b"." || name == b".." { continue; }
            if *count == limit { break true; }
            *count += 1;
            if directories {
                if matches!(name, b".git" | b"node_modules" | b"target" | b".venv" | b".nx" | b".worktree" | b".worktrees") { continue; }
                let kind = unsafe { (*entry).d_type };
                if kind == libc::DT_UNKNOWN {
                    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
                    if unsafe { libc::fstatat(dir.as_raw_fd(), (*entry).d_name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
                        return Err(last("project entry metadata"));
                    }
                    if stat.st_mode & libc::S_IFMT != libc::S_IFDIR { continue; }
                } else if kind != libc::DT_DIR { continue; }
            } else if !name.ends_with(b".json") { continue; }
            names.push(OsString::from_vec(name.to_vec()));
        };
        names.sort_unstable();
        Ok((names, truncated))
    })();
    let closed = if unsafe { libc::closedir(raw) } == 0 { Ok(()) } else { Err(Error::cleanup("task card directory", last("closedir"))) };
    merge_close(read, closed)
}

fn read_card(dir: &File, name: &OsString, remaining: &mut usize, cancel: &CancellationToken) -> Result<Vec<u8>> {
    let name = CString::new(name.as_bytes()).map_err(|_| Error::invalid("task card filename"))?;
    let mut file = open_at(dir, &name, 0)?;
    let read = (|| {
        check_cancel(cancel)?;
        let meta = file.metadata().map_err(|e| Error::io("task card metadata", e))?;
        if !meta.is_file() { return Err(Error::invalid("task card must be a regular file")); }
        let before = FileIdentity::from_metadata(&meta);
        read_card_contents(&mut file, &before, remaining, cancel)
    })();
    merge_close(read, close(file))
}

fn read_card_contents(file: &mut File, before: &FileIdentity, remaining: &mut usize, cancel: &CancellationToken) -> Result<Vec<u8>> {
    if before.size > MAX_CARD_BYTES as u64 { return Err(Error::limit("task card bytes", MAX_CARD_BYTES, before.size.min(usize::MAX as u64) as usize)); }
    let reserved = before.size as usize + 1;
    if reserved > *remaining { return Err(Error::new("OC_TASK_CARD_READ_LIMIT", "Task card list exceeds its combined read budget")); }
    *remaining -= reserved;
    let mut bytes = vec![0; reserved];
    let mut used = 0;
    while used < bytes.len() {
        check_cancel(cancel)?;
        let end = (used + crate::io::READ_CHUNK_BYTES).min(bytes.len());
        let count = file.read(&mut bytes[used..end]).map_err(|e| Error::io("task card read", e))?;
        if count == 0 { break; }
        used += count;
    }
    let after = FileIdentity::from_metadata(&file.metadata().map_err(|e| Error::io("task card metadata", e))?);
    // The publisher removes its temporary hard link after create, or the old
    // directory entry during replace, without writing to the open inode.
    let unlinked = before.nlink <= 2 && after.nlink < before.nlink
        && before.same_file(&after) && before.size == after.size
        && before.uid == after.uid && before.mode == after.mode
        && before.mtime == after.mtime && before.mtime_nanos == after.mtime_nanos;
    if used as u64 != before.size || (&after != before && !unlinked) {
        return Err(Error::new("OC_COLLECTION_CHANGED", "Task card changed while reading"));
    }
    bytes.truncate(used);
    Ok(bytes)
}

fn valid_id(id: &str) -> bool {
    id.len() <= 128 && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}
fn nonblank(value: &Value) -> bool { value.as_str().is_some_and(|s| !s.trim().is_empty()) }
fn valid_id_value(value: &Value) -> bool { value.as_str().is_some_and(valid_id) }
fn validate(value: &Value, stem: &str) -> Result<()> {
    let object = value.as_object().ok_or_else(|| Error::invalid("task card must be a JSON object"))?;
    if object.get("schema_version").and_then(Value::as_u64) != Some(1) { return Err(Error::invalid("task card schema_version must be integer 1")); }
    let id = object.get("id").and_then(Value::as_str).filter(|id| valid_id(id)).ok_or_else(|| Error::invalid("task card id"))?;
    if id != stem { return Err(Error::invalid("task card id must match filename; copied or duplicate ID under another filename")); }
    for field in ["title", "objective"] {
        if !object.get(field).is_some_and(nonblank) { return Err(Error::invalid(field)); }
    }
    if !object.get("acceptance_criteria").and_then(Value::as_array).is_some_and(|items| !items.is_empty() && items.iter().all(nonblank)) {
        return Err(Error::invalid("acceptance_criteria must contain nonempty strings"));
    }
    if !matches!(object.get("status").and_then(Value::as_str), Some("draft" | "pending" | "ready" | "running" | "reviewing" | "blocked" | "paused" | "failed" | "completed" | "cancelled" | "skipped" | "expired" | "archived")) {
        return Err(Error::invalid("task card status"));
    }
    for field in ["project_ids", "depends_on"] {
        if !object.get(field).and_then(Value::as_array).is_some_and(|items| items.iter().all(valid_id_value)) { return Err(Error::invalid(field)); }
    }
    if object.get("parent_id").is_some_and(|value| !value.is_null() && !valid_id_value(value)) { return Err(Error::invalid("parent_id")); }
    if object.get("priority").is_some_and(|value| !matches!(value.as_str(), Some("P0" | "P1" | "P2" | "P3" | "P4"))) { return Err(Error::invalid("priority")); }
    Ok(())
}

// Reject ambiguous duplicate keys and enforce depth/node limits while decoding,
// before building an unbounded tree. Optional JSON fields remain opaque.
struct CardValue<'a> { nodes: &'a mut usize, depth: usize }
impl<'de> DeserializeSeed<'de> for CardValue<'_> {
    type Value = Value;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> std::result::Result<Value, D::Error> {
        *self.nodes += 1;
        if *self.nodes > MAX_CARD_NODES || self.depth > MAX_DEPTH { return Err(de::Error::custom("task card nesting or node limit")); }
        deserializer.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for CardValue<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("a bounded JSON value") }
    fn visit_bool<E: de::Error>(self, value: bool) -> std::result::Result<Value, E> { Ok(Value::Bool(value)) }
    fn visit_i64<E: de::Error>(self, value: i64) -> std::result::Result<Value, E> { Ok(Value::Number(value.into())) }
    fn visit_u64<E: de::Error>(self, value: u64) -> std::result::Result<Value, E> { Ok(Value::Number(value.into())) }
    fn visit_f64<E: de::Error>(self, value: f64) -> std::result::Result<Value, E> { Number::from_f64(value).map(Value::Number).ok_or_else(|| E::custom("invalid JSON number")) }
    fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Value, E> { Ok(Value::String(value.to_owned())) }
    fn visit_string<E: de::Error>(self, value: String) -> std::result::Result<Value, E> { Ok(Value::String(value)) }
    fn visit_unit<E: de::Error>(self) -> std::result::Result<Value, E> { Ok(Value::Null) }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(value) = seq.next_element_seed(CardValue { nodes: &mut *self.nodes, depth: self.depth + 1 })? { items.push(value); }
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) { return Err(de::Error::custom("duplicate JSON object key")); }
            let value = map.next_value_seed(CardValue { nodes: &mut *self.nodes, depth: self.depth + 1 })?;
            object.insert(key, value);
        }
        Ok(Value::Object(object))
    }
}
fn parse(bytes: &[u8]) -> Result<(Value, usize)> {
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let mut nodes = 0;
    let malformed = |error: serde_json::Error| Error::new("OC_TASK_CARD_JSON", format!("Invalid task card JSON: {error}"));
    let value = CardValue { nodes: &mut nodes, depth: 0 }.deserialize(&mut decoder).map_err(malformed)?;
    decoder.end().map_err(malformed)?;
    Ok((value, nodes))
}

#[cfg(test)]
#[path = "task_card_tests.rs"]
mod tests;
