use super::*;
use crate::resources::ResourceBudget;
use serde_json::json;
use std::{fs, os::unix::fs::symlink};

fn io() -> BoundedIo { BoundedIo::new(ResourceBudget::default()) }
fn card(id: &str) -> Value {
    json!({"schema_version":1,"id":id,"title":"验收任务","objective":"Review the handoff",
        "acceptance_criteria":["Read receipt"],"status":"ready","project_ids":["project-a"],
        "parent_id":null,"depends_on":["not-yet-published"],"priority":"P2",
        "handoff":{"next":[{"agent":"reviewer","attempt":2}]},"unknown_extension":{"arbitrary":true}})
}
fn write_card(directory: &Path, name: &str, value: &Value) {
    fs::write(directory.join(format!("{name}.json")), serde_json::to_vec(value).unwrap()).unwrap();
}
async fn load(profile: &Path) -> TaskCardList {
    list(&io(), profile, None, &CancellationToken::new()).await.unwrap()
}
fn values(result: &TaskCardList) -> Vec<Value> {
    result.cards.iter().map(|card| serde_json::from_str(card).unwrap()).collect()
}

#[tokio::test]
async fn missing_directory_stays_missing_and_profiles_are_isolated() {
    let profile = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let other_cards = other.path().join("task-cards");
    fs::create_dir(&other_cards).unwrap();
    write_card(&other_cards, "other", &card("other"));
    let result = load(profile.path()).await;
    assert_eq!(result.directory, profile.path().join("task-cards").to_string_lossy());
    assert!(result.cards.is_empty() && result.issues.is_empty() && !result.truncated);
    assert!(!profile.path().join("task-cards").exists());
    assert_eq!(values(&load(other.path()).await), vec![card("other")]);
}

#[tokio::test]
async fn valid_cards_survive_individual_errors_and_extensions_round_trip() {
    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    write_card(&directory, "b", &card("b"));
    write_card(&directory, "a", &card("a"));
    write_card(&directory, "copied", &card("a"));
    let mut invalid_status = card("bad-status");
    invalid_status["status"] = json!("unknown");
    write_card(&directory, "bad-status", &invalid_status);
    fs::write(directory.join("broken.json"), b"{incomplete").unwrap();
    fs::write(directory.join("duplicate.json"), b"{\"id\":\"duplicate\",\"id\":\"a\"}").unwrap();
    fs::write(directory.join("invalid-utf8.json"), [0xff]).unwrap();
    write_card(&directory, "..bad", &card("..bad"));
    fs::write(directory.join("a.json.tmp"), b"ignored temporary file").unwrap();
    let result = load(profile.path()).await;
    assert_eq!(values(&result), vec![card("a"), card("b")]);
    let wire = serde_json::from_slice::<Value>(&serde_json::to_vec(&result).unwrap()).unwrap();
    assert_eq!(wire["cards"], json!([card("a").to_string(), card("b").to_string()]));
    assert_eq!(result.issues.len(), 6);
    assert!(result.issues.iter().any(|issue| issue.file == "copied.json" && issue.message.contains("duplicate ID")));
    assert!(result.issues.iter().any(|issue| issue.file == "duplicate.json" && issue.message.contains("duplicate JSON object key")));
    assert!(!result.truncated);
    assert_eq!(fs::read(directory.join("broken.json")).unwrap(), b"{incomplete");
}

#[tokio::test]
async fn wire_preserves_document_bytes_and_exact_number_spellings() {
    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    let document = concat!(
        " \t{\n",
        r#"  "schema_version":1,"id":"precise","title":"验收","objective":"Review the handoff","acceptance_criteria":["Read receipt"],"status":"ready","project_ids":[],"depends_on":[],"extension":{"integer":18446744073709551616001,"decimal":1.2345678901234567890123456700e-12,"escaped":"\u0061"}"#,
        "\r\n}\n ",
    );
    fs::write(directory.join("precise.json"), document).unwrap();
    let result = load(profile.path()).await;
    let wire: Value = serde_json::from_slice(&serde_json::to_vec(&result).unwrap()).unwrap();
    assert_eq!(wire["cards"], json!([document]));
    assert!(result.issues.is_empty());
}

#[test]
fn open_descriptor_keeps_old_card_after_atomic_replace() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("card.json");
    let staged = directory.path().join("card.json.tmp");
    let old = card("card").to_string();
    let mut new = card("card");
    new["status"] = json!("completed");
    let new = new.to_string();
    fs::write(&path, &old).unwrap();
    fs::write(&staged, &new).unwrap();
    let mut file = File::open(&path).unwrap();
    let before = FileIdentity::from_metadata(&file.metadata().unwrap());

    fs::rename(staged, &path).unwrap();
    assert_eq!(FileIdentity::from_metadata(&file.metadata().unwrap()).nlink, 0);
    let cancel = CancellationToken::new();
    let mut remaining = MAX_READ_BYTES;
    assert_eq!(read_card_contents(&mut file, &before, &mut remaining, &cancel).unwrap(), old.as_bytes());
    let dir = File::open(directory.path()).unwrap();
    assert_eq!(read_card(&dir, &OsString::from("card.json"), &mut remaining, &cancel).unwrap(), new.as_bytes());
}

#[test]
fn open_descriptor_keeps_new_card_after_publisher_removes_temporary_link() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("card.json");
    let staged = directory.path().join(".staged-card");
    let document = card("card").to_string();
    fs::write(&staged, &document).unwrap();
    fs::hard_link(&staged, &path).unwrap();
    let mut file = File::open(&path).unwrap();
    let before = FileIdentity::from_metadata(&file.metadata().unwrap());
    assert_eq!(before.nlink, 2);
    fs::remove_file(staged).unwrap();
    assert_eq!(FileIdentity::from_metadata(&file.metadata().unwrap()).nlink, 1);
    let mut remaining = MAX_READ_BYTES;
    assert_eq!(read_card_contents(&mut file, &before, &mut remaining, &CancellationToken::new()).unwrap(), document.as_bytes());
}

#[test]
fn same_size_in_place_edits_are_rejected_even_if_later_unlinked() {
    for replace in [false, true] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("card.json");
        let old = card("card").to_string();
        let new = old.replace("\"ready\"", "\"draft\"");
        fs::write(&path, &old).unwrap();
        let mut file = File::options().read(true).write(true).open(&path).unwrap();
        file.set_times(fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH)).unwrap();
        let before = FileIdentity::from_metadata(&file.metadata().unwrap());
        assert_eq!(before.size, new.len() as u64);
        fs::write(&path, &new).unwrap();
        if replace {
            let staged = directory.path().join("card.json.tmp");
            fs::write(&staged, &old).unwrap();
            fs::rename(staged, &path).unwrap();
        }
        let mut remaining = MAX_READ_BYTES;
        let error = read_card_contents(&mut file, &before, &mut remaining, &CancellationToken::new()).unwrap_err();
        assert_eq!(error.code, "OC_COLLECTION_CHANGED");
    }
}

#[test]
fn malformed_core_and_explicit_null_priority_are_rejected() {
    let valid = card("a");
    for (field, bad) in [
        ("schema_version", json!(1.0)), ("schema_version", json!(2)),
        ("id", json!("-a")), ("id", json!("a/b")), ("id", json!("a".repeat(129))),
        ("title", json!(" \t\n")), ("objective", json!(false)),
        ("acceptance_criteria", json!([])), ("acceptance_criteria", json!(["ok", " "])),
        ("status", json!("unknown")), ("project_ids", json!(["../bad"])),
        ("depends_on", json!(null)), ("parent_id", json!(".bad")), ("priority", json!(null)),
    ] {
        let mut invalid = valid.clone();
        invalid[field] = bad;
        assert!(validate(&invalid, "a").is_err(), "accepted invalid {field}");
    }
    for field in ["schema_version", "id", "title", "objective", "acceptance_criteria", "status", "project_ids", "depends_on"] {
        let mut invalid = valid.clone();
        invalid.as_object_mut().unwrap().remove(field);
        assert!(validate(&invalid, "a").is_err(), "accepted missing {field}");
    }
    let mut optional = valid;
    optional.as_object_mut().unwrap().remove("priority");
    optional.as_object_mut().unwrap().remove("parent_id");
    validate(&optional, "a").unwrap();
    assert!(valid_id(&format!("x{}", "_".repeat(127))));
}

#[tokio::test]
async fn links_and_nonregular_files_are_rejected_without_following_them() {
    let profile = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    write_card(outside.path(), "outside", &card("link"));
    let directory = profile.path().join("task-cards");
    symlink(outside.path(), &directory).unwrap();
    assert!(list(&io(), profile.path(), None, &CancellationToken::new()).await.is_err());
    fs::remove_file(&directory).unwrap();
    fs::create_dir(&directory).unwrap();
    symlink(outside.path().join("outside.json"), directory.join("link.json")).unwrap();
    fs::create_dir(directory.join("folder.json")).unwrap();
    write_card(&directory, "valid", &card("valid"));
    let result = load(profile.path()).await;
    assert_eq!(values(&result), vec![card("valid")]);
    assert_eq!(result.issues.iter().map(|issue| issue.file.as_str()).collect::<Vec<_>>(), ["folder.json", "link.json"]);
}

#[tokio::test]
async fn oversized_card_does_not_hide_a_valid_neighbor() {
    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    fs::write(directory.join("oversized.json"), vec![b' '; MAX_CARD_BYTES + 1]).unwrap();
    write_card(&directory, "valid", &card("valid"));
    let result = load(profile.path()).await;
    assert_eq!(values(&result), vec![card("valid")]);
    assert_eq!(result.issues.len(), 1);
    assert_eq!(result.issues[0].file, "oversized.json");
    assert!(result.issues[0].message.contains("task card bytes"));
    assert!(result.truncated);
}

#[test]
fn parser_limits_nodes_depth_and_duplicate_extension_keys() {
    let deep = format!("{}null{}", "[".repeat(MAX_DEPTH + 1), "]".repeat(MAX_DEPTH + 1));
    assert!(parse(deep.as_bytes()).unwrap_err().message.contains("nesting or node limit"));
    let many = format!("[{}null]", "null,".repeat(MAX_CARD_NODES));
    assert!(parse(many.as_bytes()).unwrap_err().message.contains("nesting or node limit"));
    assert!(parse(br#"{"extension":{"key":true,"key":false}}"#).unwrap_err().message.contains("duplicate JSON object key"));
    assert!(parse(br#"{} {}"#).is_err());
}

#[tokio::test]
async fn list_marks_response_budget_truncation_and_releases_io() {
    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    for index in 0..12 {
        let id = format!("card-{index:02}");
        let mut value = card(&id);
        value["attachment_text"] = json!("\\".repeat(100 * 1024));
        write_card(&directory, &id, &value);
    }
    let io = io();
    let result = list(&io, profile.path(), None, &CancellationToken::new()).await.unwrap();
    assert!(result.truncated);
    assert_eq!(result.cards.len(), 5);
    assert!(serde_json::to_vec(&result.cards).unwrap().len() <= MAX_OUTPUT_BYTES);
    assert!(result.issues[0].message.contains("response budget"));
    assert_eq!(io.resources().snapshot().global.current.files, 0);
    assert_eq!(io.resources().snapshot().global.current.file_bytes, 0);
}

#[tokio::test]
async fn directory_and_read_limits_are_explicit() {
    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    for index in 0..=MAX_ENTRIES { fs::write(directory.join(format!("tmp-{index:03}")), []).unwrap(); }
    let result = load(profile.path()).await;
    assert!(result.truncated);
    assert_eq!(result.issues.len(), 1);
    assert!(result.issues[0].message.contains("Directory exceeds"));

    let profile = tempfile::tempdir().unwrap();
    let directory = profile.path().join("task-cards");
    fs::create_dir(&directory).unwrap();
    let bad = vec![b' '; MAX_CARD_BYTES];
    for index in 0..=MAX_READ_BYTES / MAX_CARD_BYTES { fs::write(directory.join(format!("bad-{index:03}.json")), &bad).unwrap(); }
    let result = load(profile.path()).await;
    assert!(result.truncated);
    assert!(result.cards.is_empty());
    assert!(result.issues.last().unwrap().message.contains("read budget"));
}

#[tokio::test]
async fn cancellation_does_not_return_partial_success() {
    let profile = tempfile::tempdir().unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(list(&io(), profile.path(), None, &cancel).await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn project_scan_combines_sources_and_skips_links_and_unrelated_json() {
    let profile = tempfile::tempdir().unwrap();
    let global = profile.path().join("task-cards");
    fs::create_dir(&global).unwrap();
    write_card(&global, "global", &card("global"));
    let project = tempfile::tempdir().unwrap();
    let first = project.path().join("a/.oc-task-cards");
    let second = project.path().join("b/oc-task-cards");
    for path in [&first, &second] { fs::create_dir_all(path).unwrap(); }
    write_card(&first, "one", &card("one"));
    write_card(&second, "two", &card("two"));
    write_card(project.path(), "ignored", &card("ignored"));
    symlink(project.path(), project.path().join("loop")).unwrap();
    symlink(&global, project.path().join("oc-task-cards")).unwrap();
    let path = project.path().to_string_lossy().into_owned();
    let result = list(&io(), profile.path(), Some(path.clone()), &CancellationToken::new()).await.unwrap();
    assert_eq!(values(&result), vec![card("global"), card("one"), card("two")]);
    assert_eq!(serde_json::to_value(&result).unwrap()["projectPath"], path);
    assert_eq!(result.directories, vec![first.to_string_lossy(), second.to_string_lossy()]);
    let direct = list(&io(), profile.path(), Some(second.to_string_lossy().into_owned()), &CancellationToken::new()).await.unwrap();
    assert_eq!(values(&direct), vec![card("global"), card("two")]);
}

#[tokio::test]
async fn project_scan_skips_artifacts_and_reports_only_actual_overflow() {
    let profile = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let source = root.join("a-project/oc-task-cards");
    let workspace = root.join("z-workspace");
    let components = workspace.join("cache/packages/dist/components");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&components).unwrap();
    write_card(&source, "project", &card("project"));
    // Two root entries, one task card directory, and four directories in the workspace.
    for index in 0..MAX_PROJECT_ENTRIES - 7 {
        fs::write(components.join(format!("entry-{index}")), []).unwrap();
    }
    let reader = io();
    let cancel = CancellationToken::new();
    let load = || list(&reader, profile.path(), Some(root.to_str().unwrap().into()), &cancel);
    let exact = load().await.unwrap();
    assert_eq!(values(&exact), [card("project")]);
    assert!(!exact.truncated && exact.issues.is_empty(), "{exact:?}");

    fs::write(components.join("extra-entry"), []).unwrap();
    let partial = load().await.unwrap();
    assert_eq!(values(&partial), [card("project")]);
    assert!(partial.truncated);
    assert_eq!(partial.issues.len(), 1, "{:?}", partial.issues);
    assert_eq!(partial.issues[0].file, components.to_string_lossy());
    assert_eq!(partial.issues[0].message, "Project scan entry limit reached");

    for name in [".nx", ".worktree", ".worktrees", "output"] {
        let artifact = root.join(name);
        fs::rename(&workspace, &artifact).unwrap();
        let pruned = load().await.unwrap();
        assert_eq!(values(&pruned), [card("project")], "{name}");
        assert!(!pruned.truncated && pruned.issues.is_empty(), "{name}: {pruned:?}");
        fs::rename(artifact, &workspace).unwrap();
    }
}

#[tokio::test]
async fn user_can_select_the_publisher_directory_directly() {
    let profile = tempfile::tempdir().unwrap();
    let publisher = tempfile::tempdir().unwrap();
    let dir = publisher.path().join("task-cards");
    fs::create_dir(&dir).unwrap();
    write_card(&dir, "published", &card("published"));
    let path = dir.to_str().unwrap();
    let result = list(&io(), profile.path(), Some(path.into()), &CancellationToken::new()).await.unwrap();
    assert_eq!(values(&result), vec![card("published")]);
    assert_eq!(result.directories, [path]);
    assert!(result.issues.is_empty());

    let already_default = list(&io(), publisher.path(), Some(path.into()), &CancellationToken::new()).await.unwrap();
    assert_eq!(values(&already_default), vec![card("published")]);
    assert_eq!(already_default.directories, [path]);
    assert!(already_default.issues.is_empty());

    let parent = list(&io(), profile.path(), Some(publisher.path().to_str().unwrap().into()), &CancellationToken::new()).await.unwrap();
    assert!(parent.cards.is_empty() && parent.directories.is_empty());
}

#[tokio::test]
async fn task_card_budget_does_not_hide_discovered_project_directories() {
    let profile = tempfile::tempdir().unwrap();
    let global = profile.path().join("task-cards");
    fs::create_dir(&global).unwrap();
    for index in 0..=MAX_ENTRIES {
        fs::write(global.join(format!("entry-{index}")), []).unwrap();
    }
    let project = tempfile::tempdir().unwrap();
    let source = project.path().join("example/oc-task-cards");
    fs::create_dir_all(&source).unwrap();
    write_card(&source, "published", &card("published"));
    let result = list(&io(), profile.path(), Some(project.path().to_str().unwrap().into()), &CancellationToken::new()).await.unwrap();
    assert!(result.truncated && result.cards.is_empty());
    assert_eq!(result.directories, [source.to_str().unwrap()]);
}

#[tokio::test]
async fn invalid_project_keeps_global_cards_and_reports_path() {
    let profile = tempfile::tempdir().unwrap();
    let global = profile.path().join("task-cards");
    fs::create_dir(&global).unwrap();
    write_card(&global, "global", &card("global"));
    for path in ["relative".to_owned(), profile.path().join("missing").to_string_lossy().into_owned()] {
        let result = list(&io(), profile.path(), Some(path.clone()), &CancellationToken::new()).await.unwrap();
        assert_eq!(values(&result), vec![card("global")]);
        assert_eq!(result.issues[0].file, path);
    }
}
