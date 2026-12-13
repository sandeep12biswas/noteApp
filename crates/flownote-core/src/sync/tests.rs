use super::*;
use crate::merge::tests::dump;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// Cheap key derivation so tests run fast; real vaults use the default.
const FAST: KdfParams = KdfParams { memory_kib: 256, iterations: 1, parallelism: 1 };
const PASS: &str = "correct horse battery";

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("flownote-sync-{}-{}-{name}", std::process::id(), uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// One device: a real database file (attachments and backups need one).
struct Device {
    conn: Connection,
    dir: PathBuf,
    key: Option<VaultKey>,
    name: String,
}

impl Device {
    fn new(name: &str) -> Device {
        let dir = temp_dir(name);
        let mut conn = Connection::open(dir.join("flownote.sqlite3")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::migrations::run(&mut conn).unwrap();
        Device { conn, dir, key: None, name: name.to_string() }
    }

    fn connect(&mut self, target: &dyn SyncTarget) {
        self.key = Some(connect_vault(&self.conn, target, PASS, FAST).unwrap());
    }

    fn sync_with(&self, target: &dyn SyncTarget, options: SyncOptions) -> SyncReport {
        sync_once(&self.conn, target, self.key.as_ref().unwrap(), &SyncOptions { device_name: self.name.clone(), ..options }).unwrap()
    }

    fn sync(&self, target: &dyn SyncTarget) -> SyncReport {
        self.sync_with(target, SyncOptions::default())
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn doc_text(text: &str) -> Value {
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": text }] }] })
}

fn save_seg(conn: &Connection, id: &str, page_id: &str, text: &str) {
    store::save_segment(conn, &json!({ "id": id, "pageId": page_id, "x": 0, "y": 0, "w": 200, "h": 40, "content": doc_text(text) })).unwrap();
}

fn notebook(conn: &Connection) {
    store::save_folder(conn, &json!({ "id": "f1", "name": "Notes" })).unwrap();
    store::save_page(conn, &json!({ "id": "p1", "folderId": "f1", "title": "Ideas" })).unwrap();
    save_seg(conn, "s1", "p1", "hello");
}

fn texts(conn: &Connection, page_id: &str) -> Vec<String> {
    let mut t: Vec<String> =
        store::list_segments(conn, page_id).unwrap().iter().map(|s| store::flatten_tiptap_text(&s["content"])).collect();
    t.sort();
    t
}

/// Syncs every device until nothing moves, like several cycles would.
fn settle(devices: &[&Device], target: &dyn SyncTarget) {
    for _ in 0..4 {
        for d in devices {
            d.sync(target);
        }
    }
}

#[test]
fn three_devices_converge() {
    let cloud_dir = temp_dir("cloud");
    let cloud = LocalFolderTarget::new(&cloud_dir);
    let (mut a, mut b, mut c) = (Device::new("a"), Device::new("b"), Device::new("c"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    c.connect(&cloud);
    settle(&[&a, &b, &c], &cloud);
    assert_eq!(texts(&c.conn, "p1"), ["hello"]);

    // Edits everywhere, some concurrent.
    save_seg(&a.conn, "s2", "p1", "from a");
    save_seg(&b.conn, "s1", "p1", "hello, edited on b");
    store::save_page(&c.conn, &json!({ "id": "p2", "folderId": "f1", "title": "From C" })).unwrap();
    save_seg(&c.conn, "s3", "p2", "from c");
    settle(&[&a, &b, &c], &cloud);

    assert_eq!(dump(&a.conn), dump(&b.conn));
    assert_eq!(dump(&a.conn), dump(&c.conn));
    assert_eq!(texts(&a.conn, "p1"), ["from a", "hello, edited on b"]);
    assert_eq!(texts(&b.conn, "p2"), ["from c"]);
    std::fs::remove_dir_all(&cloud_dir).ok();
}

#[test]
fn the_second_device_needs_the_right_passphrase() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    a.connect(&cloud);
    let b = Device::new("b");
    assert_eq!(connect_vault(&b.conn, &cloud, "wrong", FAST).unwrap_err(), ConnectError::WrongPassphrase);
    assert!(stored_vault_key(&b.conn).unwrap().is_none());
    let key = connect_vault(&b.conn, &cloud, PASS, FAST).unwrap();
    assert_eq!(Some(key), stored_vault_key(&a.conn).unwrap(), "same vault, same key");
}

#[test]
fn the_cloud_only_ever_holds_ciphertext() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    store::save_folder(&a.conn, &json!({ "id": "f2", "name": "Secret Folder Name" })).unwrap();
    a.connect(&cloud);
    a.sync(&cloud);
    let files = cloud.list("").unwrap();
    assert!(files.len() >= 3, "{files:?}");
    for file in files {
        let bytes = cloud.get(&file.path).unwrap().unwrap();
        if file.path == VAULT_PATH {
            continue;
        }
        assert!(bytes.starts_with(b"FNE1"), "{} isn't encrypted", file.path);
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains("hello") && !text.contains("Secret Folder Name"), "{} leaks plaintext", file.path);
    }
}

#[test]
fn a_device_with_nothing_new_uploads_nothing() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    b.connect(&cloud);
    assert_eq!(a.sync(&cloud).uploaded, Some(1));
    let report = b.sync(&cloud);
    assert_eq!(report.applied.len(), 1);
    assert_eq!(report.uploaded, None, "b only received; it doesn't re-upload a's changes");
    assert_eq!(a.sync(&cloud).applied, vec![], "and a has nothing new to apply");
    assert_eq!(b.sync(&cloud).uploaded, None);
}

#[test]
fn notes_already_on_both_devices_are_merged_on_first_sync() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    store::save_folder(&b.conn, &json!({ "id": "fb", "name": "B's notes" })).unwrap();
    store::save_page(&b.conn, &json!({ "id": "pb", "folderId": "fb", "title": "Mine" })).unwrap();
    save_seg(&b.conn, "sb", "pb", "written on b before sync");
    // Pretend these were written before sync existed: nothing queued.
    b.conn.execute("DELETE FROM sync_outbox", []).unwrap();
    a.connect(&cloud);
    b.connect(&cloud);
    settle(&[&a, &b], &cloud);
    assert_eq!(dump(&a.conn), dump(&b.conn));
    assert_eq!(texts(&a.conn, "pb"), ["written on b before sync"]);
    assert_eq!(texts(&b.conn, "p1"), ["hello"]);
}

/// Fails the next `put` when asked to.
struct Flaky<'a> {
    inner: &'a dyn SyncTarget,
    fail_next_put: AtomicBool,
}

impl SyncTarget for Flaky<'_> {
    fn list(&self, prefix: &str) -> Result<Vec<RemoteFile>, String> {
        self.inner.list(prefix)
    }
    fn get(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.inner.get(path)
    }
    fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        if self.fail_next_put.swap(false, Ordering::SeqCst) {
            return Err("network went away".into());
        }
        self.inner.put(path, bytes)
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.inner.delete(path)
    }
}

#[test]
fn a_failed_upload_is_retried_without_losing_anything() {
    let memory = MemoryTarget::default();
    let cloud = Flaky { inner: &memory, fail_next_put: AtomicBool::new(false) };
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    a.connect(&cloud);
    b.connect(&cloud);
    notebook(&a.conn);
    cloud.fail_next_put.store(true, Ordering::SeqCst);
    let error = sync_once(&a.conn, &cloud, a.key.as_ref().unwrap(), &SyncOptions::default()).unwrap_err();
    assert!(error.contains("network went away"));
    let recorded: Option<String> = a.conn.query_row("SELECT last_error FROM sync_settings", [], |r| r.get(0)).unwrap();
    assert_eq!(recorded.as_deref(), Some(error.as_str()));
    assert!(memory.list("devices/").unwrap().is_empty(), "nothing half-uploaded");

    assert_eq!(a.sync(&cloud).uploaded, Some(1));
    b.sync(&cloud);
    assert_eq!(texts(&b.conn, "p1"), ["hello"]);
}

#[test]
fn an_upload_that_was_not_recorded_is_not_lost() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    a.connect(&cloud);
    b.connect(&cloud);
    notebook(&a.conn);
    a.sync(&cloud);
    b.sync(&cloud); // b applied a's file 1
    // a crashed after uploading but before recording it.
    a.conn.execute("UPDATE sync_settings SET upload_seq = 0", []).unwrap();
    a.conn.execute("UPDATE crdt_docs SET synced_heads = '[]'", []).unwrap();
    save_seg(&a.conn, "s2", "p1", "after the crash");
    assert_eq!(a.sync(&cloud).uploaded, Some(2), "a new number, never file 1 again");
    b.sync(&cloud);
    assert_eq!(texts(&b.conn, "p1"), ["after the crash", "hello"]);
    assert_eq!(dump(&a.conn), dump(&b.conn));
}

#[test]
fn a_damaged_file_is_quarantined_and_later_ones_wait_behind_it() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    a.connect(&cloud);
    b.connect(&cloud);
    notebook(&a.conn);
    a.sync(&cloud);
    save_seg(&a.conn, "s2", "p1", "second");
    a.sync(&cloud);

    let me_a = crdt::device_id(&a.conn).unwrap();
    let first = changes_path(&me_a, 1);
    let good = cloud.get(&first).unwrap().unwrap();
    let mut damaged = good.clone();
    let last = damaged.len() - 1;
    damaged[last] ^= 0xff;
    cloud.put(&first, &damaged).unwrap();

    let report = b.sync(&cloud);
    assert_eq!(report.quarantined, std::slice::from_ref(&first));
    assert_eq!(report.waiting, [changes_path(&me_a, 2)]);
    assert!(report.applied.is_empty());
    assert_eq!(dump(&b.conn)["pages"], json!([]), "nothing applied out of order");
    let held: i64 = b.conn.query_row("SELECT COUNT(*) FROM sync_quarantine", [], |r| r.get(0)).unwrap();
    assert_eq!(held, 1);

    // The file reads correctly again (e.g. a sync client finished writing it).
    cloud.put(&first, &good).unwrap();
    let report = b.sync(&cloud);
    assert_eq!(report.applied.len(), 2);
    assert_eq!(texts(&b.conn, "p1"), ["hello", "second"]);
    let held: i64 = b.conn.query_row("SELECT COUNT(*) FROM sync_quarantine", [], |r| r.get(0)).unwrap();
    assert_eq!(held, 0);
}

/// Hides files under a prefix, as if they hadn't arrived yet.
struct Hiding<'a> {
    inner: &'a dyn SyncTarget,
    hidden: Mutex<Option<String>>,
}

impl SyncTarget for Hiding<'_> {
    fn list(&self, prefix: &str) -> Result<Vec<RemoteFile>, String> {
        let hidden = self.hidden.lock().unwrap().clone();
        Ok(self.inner.list(prefix)?.into_iter().filter(|f| hidden.as_ref().is_none_or(|h| !f.path.starts_with(h))).collect())
    }
    fn get(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.inner.get(path)
    }
    fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.inner.put(path, bytes)
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.inner.delete(path)
    }
}

#[test]
fn a_bundle_waits_for_the_changes_it_builds_on() {
    let memory = MemoryTarget::default();
    let cloud = Hiding { inner: &memory, hidden: Mutex::new(None) };
    let (mut a, mut b, mut c) = (Device::new("a"), Device::new("b"), Device::new("c"));
    for d in [&mut a, &mut b, &mut c] {
        d.connect(&cloud);
    }
    notebook(&a.conn);
    a.sync(&cloud);
    b.sync(&cloud);
    save_seg(&b.conn, "s1", "p1", "hello from b"); // builds on a's segment
    b.sync(&cloud);

    // c sees b's file before a's has arrived.
    *cloud.hidden.lock().unwrap() = Some(format!("devices/{}/", crdt::device_id(&a.conn).unwrap()));
    let report = c.sync(&cloud);
    assert!(report.applied.is_empty());
    assert_eq!(report.waiting.len(), 1);
    assert_eq!(dump(&c.conn)["segments"], json!([]));

    *cloud.hidden.lock().unwrap() = None;
    let report = c.sync(&cloud);
    assert_eq!(report.applied.len(), 2);
    assert_eq!(texts(&c.conn, "p1"), ["hello from b"]);
}

#[test]
fn a_mass_delete_waits_for_confirmation() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    store::save_folder(&a.conn, &json!({ "id": "f1", "name": "Notes" })).unwrap();
    for i in 0..10 {
        store::save_page(&a.conn, &json!({ "id": format!("p{i}"), "folderId": "f1", "title": format!("Page {i}") })).unwrap();
    }
    a.connect(&cloud);
    b.connect(&cloud);
    settle(&[&a, &b], &cloud);
    for i in 0..8 {
        store::delete_page(&b.conn, &format!("p{i}")).unwrap();
    }
    b.sync(&cloud);

    let report = a.sync(&cloud);
    let held = report.held_back.expect("held back");
    assert_eq!((held.pages_deleted, held.pages_total), (8, 10));
    assert_eq!(dump(&a.conn)["pages"].as_array().unwrap().len(), 10, "nothing deleted yet");
    // Still held on the next ordinary cycle.
    assert!(a.sync(&cloud).held_back.is_some());

    let report = a.sync_with(&cloud, SyncOptions { allow_mass_delete: true, ..Default::default() });
    assert!(report.held_back.is_none());
    assert_eq!(dump(&a.conn)["pages"].as_array().unwrap().len(), 2);
}

#[test]
fn attachments_travel_as_encrypted_blobs() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    let photo = b"\x89PNG not really a photo".to_vec();
    store::save_attachment(
        &a.conn,
        &json!({ "id": "att1", "segmentId": "s1", "fileName": "photo.png", "mimeType": "image/png", "dataBase64": b64().encode(&photo) }),
    )
    .unwrap();
    a.connect(&cloud);
    b.connect(&cloud);
    assert_eq!(a.sync(&cloud).blobs_uploaded, 1);
    let blob = cloud.get(&blob_path(&store::sha256_hex(&photo))).unwrap().unwrap();
    assert!(blob.starts_with(b"FNE1") && !blob.windows(4).any(|w| w == b"PNG "));

    assert_eq!(b.sync(&cloud).blobs_downloaded, 1);
    let path = store::get_attachment(&b.conn, "att1").unwrap().unwrap()["path"].as_str().unwrap().to_string();
    assert_eq!(std::fs::read(path).unwrap(), photo);
    assert_eq!(a.sync(&cloud).blobs_uploaded, 0, "uploaded once");
}

#[test]
fn the_database_is_backed_up_before_the_first_sync() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    a.sync(&cloud);
    let backups: Vec<PathBuf> = std::fs::read_dir(a.dir.join("backups")).unwrap().map(|e| e.unwrap().path()).collect();
    assert_eq!(backups.len(), 1, "once, not every cycle");
    let copy = Connection::open(&backups[0]).unwrap();
    let pages: i64 = copy.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0)).unwrap();
    assert_eq!(pages, 1);
}

#[test]
fn a_missing_or_replaced_vault_stops_sync() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);

    let vault = cloud.get(VAULT_PATH).unwrap().unwrap();
    cloud.delete(VAULT_PATH).unwrap();
    let error = sync_once(&a.conn, &cloud, a.key.as_ref().unwrap(), &SyncOptions::default()).unwrap_err();
    assert!(error.contains("no longer has FlowNote's vault.json"), "{error}");

    let (other, _) = crypto::create_vault("someone else", FAST).unwrap();
    cloud.put(VAULT_PATH, other.to_string().as_bytes()).unwrap();
    let error = sync_once(&a.conn, &cloud, a.key.as_ref().unwrap(), &SyncOptions::default()).unwrap_err();
    assert!(error.contains("different FlowNote vault"), "{error}");

    cloud.put(VAULT_PATH, &vault).unwrap();
    a.sync(&cloud);
    assert_eq!(texts(&a.conn, "p1"), ["hello"], "local notes untouched throughout");
}

#[test]
fn peers_are_named_from_their_info_file() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("Laptop"), Device::new("Phone"));
    notebook(&a.conn);
    a.connect(&cloud);
    b.connect(&cloud);
    a.sync(&cloud);
    b.sync(&cloud);
    let name: String = b.conn.query_row("SELECT name FROM sync_peers", [], |r| r.get(0)).unwrap();
    assert_eq!(name, "Laptop");
}

#[test]
fn change_file_names_parse_back() {
    assert_eq!(parse_changes_path(&changes_path("dev-1", 42)), Some(("dev-1".to_string(), 42)));
    assert_eq!(parse_changes_path("devices/dev-1/info.json.enc"), None);
    assert_eq!(parse_changes_path("devices/a/b/changes/1.bundle.enc"), None);
    assert_eq!(parse_snapshot_path(&snapshot_path("dev-1", 7)), Some(("dev-1".to_string(), 7)));
    assert_eq!(parse_changes_path(&snapshot_path("dev-1", 7)), None, "a snapshot isn't a change file");
    assert_eq!(parse_snapshot_path("devices/dev-1/info.json.enc"), None);
}

#[test]
fn reconnecting_to_the_same_vault_keeps_going() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    settle(&[&a, &b], &cloud);
    let seq: i64 = a.conn.query_row("SELECT upload_seq FROM sync_settings", [], |r| r.get(0)).unwrap();

    a.connect(&cloud); // e.g. after "Disconnect", the same folder again
    let seq_after: i64 = a.conn.query_row("SELECT upload_seq FROM sync_settings", [], |r| r.get(0)).unwrap();
    assert_eq!(seq_after, seq, "same vault: numbering continues");
    save_seg(&a.conn, "s2", "p1", "after reconnect");
    settle(&[&a, &b], &cloud);
    assert_eq!(texts(&b.conn, "p1"), ["after reconnect", "hello"]);
}

#[test]
fn joining_a_new_vault_uploads_everything_including_other_devices_notes() {
    let old_cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&old_cloud);
    a.sync(&old_cloud);
    b.connect(&old_cloud);
    settle(&[&a, &b], &old_cloud);
    // A page only B ever wrote: A's own log never carried it.
    store::save_page(&b.conn, &json!({ "id": "p2", "folderId": "f1", "title": "From B" })).unwrap();
    save_seg(&b.conn, "s9", "p2", "written on b");
    settle(&[&a, &b], &old_cloud);
    assert_eq!(texts(&a.conn, "p2"), ["written on b"]);

    // Cleanup bookkeeping about the old cloud's blobs (#52) mustn't carry over.
    a.conn.execute("INSERT INTO sync_blob_orphans (sha256, since) VALUES ('old-blob', 1)", []).unwrap();
    a.conn.execute("UPDATE sync_settings SET blobs_gc_at = 1 WHERE id = 1", []).unwrap();

    // A moves to a new, empty cloud; C joins it there. B never does.
    let new_cloud = MemoryTarget::default();
    a.connect(&new_cloud);
    let orphans: i64 = a.conn.query_row("SELECT COUNT(*) FROM sync_blob_orphans", [], |r| r.get(0)).unwrap();
    assert_eq!(orphans, 0, "#52 AC3: the old vault's orphans are forgotten");
    let gc_at: Option<i64> = a.conn.query_row("SELECT blobs_gc_at FROM sync_settings", [], |r| r.get(0)).unwrap();
    assert_eq!(gc_at, None);
    let seq: i64 = a.conn.query_row("SELECT upload_seq FROM sync_settings", [], |r| r.get(0)).unwrap();
    assert_eq!(seq, 0, "new vault: numbering starts again");
    let peers: i64 = a.conn.query_row("SELECT COUNT(*) FROM sync_peers", [], |r| r.get(0)).unwrap();
    assert_eq!(peers, 0, "devices of the old vault are forgotten");
    a.sync(&new_cloud);
    assert!(new_cloud.get(&changes_path(&crdt::device_id(&a.conn).unwrap(), 1)).unwrap().is_some());

    let mut c = Device::new("c");
    c.connect(&new_cloud);
    settle(&[&a, &c], &new_cloud);
    assert_eq!(texts(&c.conn, "p1"), ["hello"]);
    assert_eq!(texts(&c.conn, "p2"), ["written on b"], "B's page reached C through A's log");
    assert_eq!(dump(&a.conn), dump(&c.conn));
}

// ------------------------------------------------------------ compaction (S8)

/// Compaction rules for tests: a snapshot after `files` change files, every
/// ack counted, deletion retried every cycle.
fn rules(files: usize) -> CompactRules {
    CompactRules { after_files: files, after_bytes: u64::MAX, stale_ack_ms: i64::MAX, retry_ms: 0 }
}

fn compacting(files: usize) -> SyncOptions {
    SyncOptions { compact: Some(rules(files)), ..Default::default() }
}

/// Upload numbers of `device`'s change files in the cloud.
fn change_files(cloud: &dyn SyncTarget, device: &Device) -> Vec<u64> {
    let me = crdt::device_id(&device.conn).unwrap();
    cloud.list(&format!("devices/{me}/changes/")).unwrap().iter().filter_map(|f| parse_changes_path(&f.path)).map(|(_, s)| s).collect()
}

fn snapshots(cloud: &dyn SyncTarget, device: &Device) -> Vec<u64> {
    let me = crdt::device_id(&device.conn).unwrap();
    cloud.list(&format!("devices/{me}/")).unwrap().iter().filter_map(|f| parse_snapshot_path(&f.path)).map(|(_, s)| s).collect()
}

/// `n` more edits on `device`, each uploaded as its own change file.
fn edits(device: &Device, cloud: &dyn SyncTarget, from: usize, n: usize) {
    for i in from..from + n {
        save_seg(&device.conn, &format!("e{i}"), "p1", &format!("edit {i}"));
        assert!(device.sync(cloud).uploaded.is_some());
    }
}

#[test]
fn a_grown_log_is_compacted_once_everyone_has_applied_it() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    edits(&a, &cloud, 0, 3);
    assert_eq!(change_files(&cloud, &a), [1, 2, 3, 4]);
    b.sync(&cloud); // applies 1..4 and acks it

    let report = a.sync_with(&cloud, compacting(3));
    assert_eq!(report.snapshot, Some(4));
    assert_eq!(report.compacted, 4);
    assert!(change_files(&cloud, &a).is_empty());
    assert_eq!(snapshots(&cloud, &a), [4]);

    // Later edits go on as change files after the snapshot, and b keeps up.
    edits(&a, &cloud, 3, 1);
    assert_eq!(change_files(&cloud, &a), [5]);
    b.sync(&cloud);
    assert_eq!(dump(&a.conn), dump(&b.conn));

    // Below the threshold again: no new snapshot, nothing deleted.
    let report = a.sync_with(&cloud, compacting(3));
    assert_eq!((report.snapshot, report.compacted), (None, 0));
}

#[test]
fn a_new_device_joins_from_the_snapshot() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    edits(&a, &cloud, 0, 4);
    b.sync(&cloud);
    a.sync_with(&cloud, compacting(3));
    edits(&a, &cloud, 4, 1); // one file after the snapshot
    assert_eq!(change_files(&cloud, &a), [6]);

    let mut c = Device::new("c");
    c.connect(&cloud);
    let report = c.sync(&cloud);
    let a_id = crdt::device_id(&a.conn).unwrap();
    assert_eq!(report.snapshots_applied, std::slice::from_ref(&a_id));
    assert_eq!(report.applied.iter().map(|(_, s)| *s).collect::<Vec<_>>(), [5, 6], "snapshot (5), then file 6");
    assert_eq!(dump(&c.conn), dump(&a.conn));
}

#[test]
fn a_device_back_after_a_long_time_catches_up_from_the_snapshot() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    b.sync(&cloud); // applied a's 1, then goes away
    edits(&a, &cloud, 0, 5);

    // While b's ack is recent it holds deletion back at what b applied…
    let report = a.sync_with(&cloud, compacting(3));
    assert_eq!(report.snapshot, Some(6));
    assert_eq!(change_files(&cloud, &a), [2, 3, 4, 5, 6], "only file 1, which b applied, is gone");

    // …once it's stale (a lost device), it doesn't.
    let stale = SyncOptions { compact: Some(CompactRules { stale_ack_ms: -1, ..rules(3) }), ..Default::default() };
    assert_eq!(a.sync_with(&cloud, stale).compacted, 5);
    assert!(change_files(&cloud, &a).is_empty());

    // b returns: the files it needs are gone, the snapshot covers them.
    let report = b.sync(&cloud);
    assert_eq!(report.snapshots_applied.len(), 1);
    assert_eq!(dump(&b.conn), dump(&a.conn));
}

#[test]
fn a_held_back_deletion_is_retried_later_not_every_cycle() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    b.sync(&cloud); // acks 1
    edits(&a, &cloud, 0, 3);
    let patient = SyncOptions { compact: Some(CompactRules { retry_ms: i64::MAX, ..rules(3) }), ..Default::default() };
    assert_eq!(a.sync_with(&cloud, patient.clone()).compacted, 1, "the snapshot's own cycle deletes what it can");
    b.sync(&cloud); // now acks 4
    assert_eq!(a.sync_with(&cloud, patient).compacted, 0, "not retried before retry_ms");
    assert_eq!(a.sync_with(&cloud, compacting(3)).compacted, 3, "retried once due");
}

/// Stores garbage instead of any snapshot written to it.
struct BreaksSnapshots(MemoryTarget);

impl SyncTarget for BreaksSnapshots {
    fn list(&self, prefix: &str) -> Result<Vec<RemoteFile>, String> {
        self.0.list(prefix)
    }
    fn get(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.0.get(path)
    }
    fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        if parse_snapshot_path(path).is_some() { self.0.put(path, b"FNE1 not really") } else { self.0.put(path, bytes) }
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.0.delete(path)
    }
}

#[test]
fn a_snapshot_that_does_not_read_back_deletes_nothing() {
    let cloud = BreaksSnapshots(MemoryTarget::default());
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    edits(&a, &cloud, 0, 3);
    b.sync(&cloud);
    let e = sync_once(&a.conn, &cloud, a.key.as_ref().unwrap(), &compacting(3)).unwrap_err();
    assert!(e.contains("snapshot doesn't read back"), "{e}");
    assert_eq!(change_files(&cloud, &a), [1, 2, 3, 4], "nothing deleted");

    // And a reader treats a broken snapshot like a broken change file.
    let mut c = Device::new("c");
    c.connect(&cloud);
    let report = c.sync(&cloud);
    assert_eq!(report.quarantined.len(), 1, "{report:?}");
    assert!(report.quarantined[0].contains("snapshot-"));
    assert!(texts(&c.conn, "p1").is_empty(), "nothing half-applied; a's files wait");
}

#[test]
fn a_mass_delete_inside_a_snapshot_still_waits_for_confirmation() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    store::save_folder(&a.conn, &json!({ "id": "f1", "name": "Notes" })).unwrap();
    for i in 0..10 {
        store::save_page(&a.conn, &json!({ "id": format!("p{i}"), "folderId": "f1", "title": format!("Page {i}") })).unwrap();
    }
    a.connect(&cloud);
    b.connect(&cloud);
    settle(&[&a, &b], &cloud);
    for i in 0..8 {
        store::delete_page(&a.conn, &format!("p{i}")).unwrap();
        a.sync(&cloud);
    }
    let stale = SyncOptions { compact: Some(CompactRules { stale_ack_ms: -1, ..rules(3) }), ..Default::default() };
    a.sync_with(&cloud, stale);
    assert!(change_files(&cloud, &a).is_empty());

    let report = b.sync(&cloud);
    let held = report.held_back.expect("held back");
    assert_eq!((held.pages_deleted, held.pages_total), (8, 10));
    assert_eq!(dump(&b.conn)["pages"].as_array().unwrap().len(), 10, "nothing deleted yet");
    b.sync_with(&cloud, SyncOptions { allow_mass_delete: true, ..Default::default() });
    assert_eq!(dump(&b.conn), dump(&a.conn));
}

#[test]
fn three_devices_converge_with_two_of_them_compacting() {
    let cloud_dir = temp_dir("cloud");
    let cloud = LocalFolderTarget::new(&cloud_dir);
    let (mut a, mut b, mut c) = (Device::new("a"), Device::new("b"), Device::new("c"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    c.connect(&cloud);
    settle(&[&a, &b, &c], &cloud);
    for round in 0..4 {
        save_seg(&a.conn, &format!("a{round}"), "p1", &format!("a {round}"));
        save_seg(&b.conn, &format!("b{round}"), "p1", &format!("b {round}"));
        save_seg(&c.conn, "s1", "p1", &format!("hello from c, round {round}"));
        a.sync_with(&cloud, compacting(2));
        b.sync_with(&cloud, compacting(2));
        c.sync(&cloud);
    }
    for _ in 0..3 {
        a.sync_with(&cloud, compacting(2));
        b.sync_with(&cloud, compacting(2));
        c.sync(&cloud);
    }
    assert!(!snapshots(&cloud, &a).is_empty() && !snapshots(&cloud, &b).is_empty());
    assert_eq!(dump(&a.conn), dump(&b.conn));
    assert_eq!(dump(&a.conn), dump(&c.conn));

    // A fourth device joining now gets the same notes from snapshots + files.
    let mut d = Device::new("d");
    d.connect(&cloud);
    settle(&[&d], &cloud);
    assert_eq!(dump(&d.conn), dump(&a.conn));
    std::fs::remove_dir_all(&cloud_dir).ok();
}

// ------------------------------------------------- device info (S8)

#[test]
fn a_device_that_only_reads_still_shows_up_and_renames_reach_the_others() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    b.connect(&cloud);
    let announce = || SyncOptions { announce: true, ..Default::default() };
    assert_eq!(b.sync_with(&cloud, announce()).uploaded, None, "b has nothing of its own to upload");
    a.sync(&cloud);
    let peer = |d: &Device| -> (Option<String>, Option<i64>) {
        d.conn.query_row("SELECT name, last_seen_at FROM sync_peers", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    };
    let (name, seen) = peer(&a);
    assert_eq!(name.as_deref(), Some("b"), "b announced itself without uploading anything");
    assert!(seen.is_some());

    // Renamed while idle: a sees it on its next announce cycle…
    b.name = "b renamed".into();
    b.sync_with(&cloud, announce());
    a.sync(&cloud);
    assert_eq!(peer(&a).0.as_deref(), Some("b"), "an ordinary cycle doesn't re-read an idle device");
    a.sync_with(&cloud, announce());
    assert_eq!(peer(&a).0.as_deref(), Some("b renamed"));

    // …and right away once the renamed device uploads something.
    b.name = "b again".into();
    save_seg(&b.conn, "s2", "p1", "from b");
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(peer(&a).0.as_deref(), Some("b again"));
}

/// Keeps a copy of the cloud as it was right after a change file was stored:
/// what another device would see if it synced in the middle of the upload.
struct SnapshotsMidUpload<'a> {
    inner: &'a MemoryTarget,
    mid_upload: Mutex<Option<MemoryTarget>>,
}

impl SyncTarget for SnapshotsMidUpload<'_> {
    fn list(&self, prefix: &str) -> Result<Vec<RemoteFile>, String> {
        self.inner.list(prefix)
    }
    fn get(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.inner.get(path)
    }
    fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.inner.put(path, bytes)?;
        let mut snapshot = self.mid_upload.lock().unwrap();
        if path.contains("/changes/") && snapshot.is_none() {
            let copy = MemoryTarget::default();
            for file in self.inner.list("")? {
                copy.put(&file.path, &self.inner.get(&file.path)?.unwrap())?;
            }
            *snapshot = Some(copy);
        }
        Ok(())
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.inner.delete(path)
    }
}

fn peer_names(conn: &Connection) -> Vec<String> {
    conn.prepare("SELECT name FROM sync_peers ORDER BY name").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
}

#[test]
fn a_rename_reaches_a_device_that_pulls_in_the_middle_of_the_upload() {
    let memory = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("Phone"));
    a.connect(&memory);
    b.connect(&memory);
    notebook(&b.conn);
    b.sync(&memory);
    a.sync(&memory);
    assert_eq!(peer_names(&a.conn), ["Phone"]);

    // B is renamed and edits a note; A syncs while B's upload is half done…
    b.name = "Work phone".into();
    save_seg(&b.conn, "s2", "p1", "from the phone");
    let cloud = SnapshotsMidUpload { inner: &memory, mid_upload: Mutex::new(None) };
    b.sync(&cloud);
    let mid_upload = cloud.mid_upload.lock().unwrap().take().expect("B uploaded a change file");
    a.sync(&mid_upload);
    assert_eq!(texts(&a.conn, "p1"), ["from the phone", "hello"], "A applied B's edit mid-upload");
    // …then again once it's finished. Either way A must know the new name:
    // it never re-reads B's info for a change it has already applied.
    a.sync(&memory);
    assert_eq!(peer_names(&a.conn), ["Work phone"]);
}

// ---- Table templates (#58, tests: #51) ----

fn save_template(conn: &Connection, name: &str, cols: i64) {
    let table = json!({ "type": "table", "attrs": { "cols": cols } });
    store::save_table_template(conn, &json!({ "name": name, "table": table, "includesContents": true })).unwrap();
}

/// (name, cols) of every template on this device.
fn templates(conn: &Connection) -> Vec<(String, i64)> {
    store::list_table_templates(conn)
        .unwrap()
        .iter()
        .map(|t| (t["name"].as_str().unwrap().to_string(), t["table"]["attrs"]["cols"].as_i64().unwrap()))
        .collect()
}

fn two_synced_devices(cloud: &dyn SyncTarget) -> (Device, Device) {
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    a.connect(cloud);
    b.connect(cloud);
    settle(&[&a, &b], cloud);
    (a, b)
}

// #51 AC1-AC3: save on A → on B; rename on B → on A, old name gone; delete → gone everywhere.
#[test]
fn table_templates_sync_saves_renames_and_deletes() {
    let cloud = MemoryTarget::default();
    let (a, b) = two_synced_devices(&cloud);

    save_template(&a.conn, "Budget", 3);
    settle(&[&a, &b], &cloud);
    assert_eq!(templates(&b.conn), [("Budget".to_string(), 3)]);

    store::rename_table_template(&b.conn, "Budget", "Costs").unwrap();
    settle(&[&a, &b], &cloud);
    assert_eq!(templates(&a.conn), [("Costs".to_string(), 3)], "renamed, and no `Budget` left behind");

    save_template(&a.conn, "Costs", 5); // an edit travels too
    settle(&[&a, &b], &cloud);
    assert_eq!(templates(&b.conn), [("Costs".to_string(), 5)]);

    store::delete_table_template(&a.conn, "Costs").unwrap();
    settle(&[&a, &b], &cloud);
    assert!(templates(&a.conn).is_empty());
    assert!(templates(&b.conn).is_empty());
    assert_eq!(dump(&a.conn), dump(&b.conn));
}

// #51 AC4: names differing only in case are one template once settled.
#[test]
fn templates_named_alike_on_two_devices_settle_to_one() {
    let cloud = MemoryTarget::default();
    let (a, b) = two_synced_devices(&cloud);
    save_template(&a.conn, "Budget", 3);
    save_template(&b.conn, "budget", 4);
    settle(&[&a, &b], &cloud);
    let (on_a, on_b) = (templates(&a.conn), templates(&b.conn));
    assert_eq!(on_a, on_b);
    assert_eq!(on_a.len(), 1, "{on_a:?}");
    assert!(["Budget", "budget"].contains(&on_a[0].0.as_str()));
    assert_eq!(dump(&a.conn), dump(&b.conn));
}

// #51 AC4 (first sync): both devices had a same-named template before sync was on.
#[test]
fn templates_already_on_both_devices_settle_to_one_on_first_sync() {
    let cloud = MemoryTarget::default();
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    save_template(&a.conn, "Budget", 3);
    save_template(&b.conn, "BUDGET", 4);
    for d in [&a, &b] {
        d.conn.execute("DELETE FROM sync_outbox", []).unwrap(); // left to bootstrap
    }
    a.connect(&cloud);
    b.connect(&cloud);
    settle(&[&a, &b], &cloud);
    assert_eq!(templates(&a.conn), templates(&b.conn));
    assert_eq!(templates(&a.conn).len(), 1);
}

// #51 AC5: a device that synced before V14 never bootstraps again; V14's
// queue statement is what uploads the templates it already had.
#[test]
fn a_device_that_synced_before_v14_uploads_its_existing_templates() {
    let cloud = MemoryTarget::default();
    let (a, b) = two_synced_devices(&cloud);
    // Before V14 there were no template triggers: saving queued nothing.
    save_template(&a.conn, "Budget", 3);
    a.conn.execute("DELETE FROM sync_outbox", []).unwrap();
    settle(&[&a, &b], &cloud);
    assert!(templates(&b.conn).is_empty(), "nothing queued, nothing sent");

    // The upgrade: V14's last statement.
    let v14 = include_str!("../../migrations/V14__sync_templates.sql");
    let queue = &v14[v14.rfind("INSERT OR IGNORE INTO sync_outbox").unwrap()..];
    assert_eq!(a.conn.execute(queue, []).unwrap(), 1);
    settle(&[&a, &b], &cloud);
    assert_eq!(templates(&b.conn), [("Budget".to_string(), 3)]);
    assert_eq!(dump(&a.conn), dump(&b.conn));
}

// #51: a device with no templates queues nothing on upgrade, so it uploads nothing new.
#[test]
fn upgrading_a_device_without_templates_uploads_nothing() {
    let cloud = MemoryTarget::default();
    let (a, _b) = two_synced_devices(&cloud);
    let v14 = include_str!("../../migrations/V14__sync_templates.sql");
    let queue = &v14[v14.rfind("INSERT OR IGNORE INTO sync_outbox").unwrap()..];
    assert_eq!(a.conn.execute(queue, []).unwrap(), 0);
    assert_eq!(a.sync(&cloud).uploaded, None);
}

// ---- Cloud attachment cleanup: the gc_blobs step (#53) ----

const DAY: i64 = 24 * 60 * 60 * 1000;

fn gc(grace_ms: i64, every_ms: i64) -> SyncOptions {
    SyncOptions { gc_blobs: Some(BlobGcRules { grace_ms, every_ms }), ..Default::default() }
}

fn attach(conn: &Connection, id: &str, bytes: &[u8]) -> String {
    store::save_attachment(
        conn,
        &json!({ "id": id, "segmentId": "s1", "fileName": "f.bin", "mimeType": "application/octet-stream", "dataBase64": b64().encode(bytes) }),
    )
    .unwrap();
    store::sha256_hex(bytes)
}

fn orphans(conn: &Connection) -> Vec<String> {
    conn.prepare("SELECT sha256 FROM sync_blob_orphans ORDER BY sha256")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

/// Moves every orphan's "unreferenced since" back by `ms`, as if that long had passed.
fn age_orphans(conn: &Connection, ms: i64) {
    conn.execute("UPDATE sync_blob_orphans SET since = since - ?1", [ms]).unwrap();
}

fn blob_in_cloud(cloud: &dyn SyncTarget, sha: &str) -> bool {
    cloud.get(&blob_path(sha)).unwrap().is_some()
}

// #53 AC2-AC4: an unreferenced blob is noted, kept through the grace
// period, then deleted; a referenced one is never touched.
#[test]
fn an_unreferenced_blob_is_deleted_only_after_the_grace_period() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    let kept = attach(&a.conn, "keep", b"kept file");
    let dropped = attach(&a.conn, "drop", b"dropped file");
    a.connect(&cloud);
    assert_eq!(a.sync(&cloud).blobs_uploaded, 2);

    store::delete_attachment(&a.conn, "drop").unwrap();
    let report = a.sync_with(&cloud, gc(30 * DAY, 0));
    assert_eq!(report.blobs_deleted, 0, "still inside the grace period");
    assert_eq!(orphans(&a.conn), std::slice::from_ref(&dropped));
    assert!(blob_in_cloud(&cloud, &dropped));

    age_orphans(&a.conn, 29 * DAY);
    assert_eq!(a.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 0, "29 days: not yet");
    age_orphans(&a.conn, DAY);
    assert_eq!(a.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 1, "30 days: deleted");
    assert!(!blob_in_cloud(&cloud, &dropped));
    assert!(blob_in_cloud(&cloud, &kept), "a referenced blob is never deleted");
    assert!(orphans(&a.conn).is_empty(), "its row goes with it");
}

// #53 AC1: the step runs at most every `every_ms`, and records when it ran.
#[test]
fn blob_cleanup_runs_at_most_once_per_interval() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    let sha = attach(&a.conn, "x", b"x");
    a.connect(&cloud);
    a.sync_with(&cloud, gc(0, DAY)); // first run: referenced, nothing to do
    let gc_at = |d: &Device| d.conn.query_row("SELECT blobs_gc_at FROM sync_settings", [], |r| r.get::<_, Option<i64>>(0)).unwrap();
    let first = gc_at(&a).expect("recorded");

    store::delete_attachment(&a.conn, "x").unwrap();
    assert_eq!(a.sync_with(&cloud, gc(0, DAY)).blobs_deleted, 0, "checked less than a day ago");
    assert_eq!(gc_at(&a), Some(first));
    assert!(orphans(&a.conn).is_empty(), "it didn't even look");

    a.conn.execute("UPDATE sync_settings SET blobs_gc_at = blobs_gc_at - ?1", [DAY]).unwrap();
    assert_eq!(a.sync_with(&cloud, gc(0, DAY)).blobs_deleted, 1, "a day later it runs");
    assert!(!blob_in_cloud(&cloud, &sha));
    assert!(gc_at(&a).unwrap() >= first);
    assert_eq!(a.sync(&cloud).blobs_deleted, 0, "without rules (`None`) it never runs");
}

// #53 AC3: a blob referenced again leaves the list (its timer starts over),
// and one that vanished from the cloud is forgotten.
#[test]
fn orphan_rows_follow_references_and_the_cloud() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    let photo = attach(&a.conn, "p", b"photo");
    let other = attach(&a.conn, "o", b"other");
    a.connect(&cloud);
    a.sync(&cloud);
    store::delete_attachment(&a.conn, "p").unwrap();
    store::delete_attachment(&a.conn, "o").unwrap();
    a.sync_with(&cloud, gc(30 * DAY, 0));
    let mut both = vec![photo.clone(), other.clone()];
    both.sort();
    assert_eq!(orphans(&a.conn), both);

    attach(&a.conn, "p2", b"photo"); // the same file attached again
    cloud.delete(&blob_path(&other)).unwrap(); // and another device already removed this one
    a.sync_with(&cloud, gc(30 * DAY, 0));
    assert!(orphans(&a.conn).is_empty());
    assert!(blob_in_cloud(&cloud, &photo));
}

// #53 AC2: a blob nobody ever referenced (orphaned before this feature) is
// noted and removed like any other.
#[test]
fn a_blob_orphaned_before_cleanup_existed_is_removed() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    a.connect(&cloud);
    a.sync(&cloud);
    let stray = "0".repeat(64);
    cloud.put(&blob_path(&stray), b"old").unwrap();
    a.sync_with(&cloud, gc(30 * DAY, 0));
    assert_eq!(orphans(&a.conn), std::slice::from_ref(&stray));
    age_orphans(&a.conn, 30 * DAY);
    assert_eq!(a.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 1);
    assert!(!blob_in_cloud(&cloud, &stray));
}

/// Refuses every delete.
struct NoDeletes<'a>(&'a MemoryTarget);

impl SyncTarget for NoDeletes<'_> {
    fn list(&self, prefix: &str) -> Result<Vec<RemoteFile>, String> {
        self.0.list(prefix)
    }
    fn get(&self, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.0.get(path)
    }
    fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.0.put(path, bytes)
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        Err(format!("{path}: refused"))
    }
}

// #53 AC4: a failed delete isn't a failed cycle; it's retried next run.
#[test]
fn a_failed_blob_delete_is_retried_on_the_next_run() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    let sha = attach(&a.conn, "x", b"x");
    a.connect(&cloud);
    a.sync(&cloud);
    store::delete_attachment(&a.conn, "x").unwrap();

    let report = a.sync_with(&NoDeletes(&cloud), gc(0, 0)); // sync_with unwraps: the cycle succeeded
    assert_eq!(report.blobs_deleted, 0);
    assert_eq!(orphans(&a.conn), std::slice::from_ref(&sha), "kept for the next run");
    assert!(blob_in_cloud(&cloud, &sha));

    assert_eq!(a.sync_with(&cloud, gc(0, 0)).blobs_deleted, 1);
    assert!(!blob_in_cloud(&cloud, &sha));
}

// #53: references in page documents count, not only local rows: an
// attachment whose row isn't on this device (e.g. not downloaded) still
// protects its blob.
#[test]
fn a_reference_known_only_from_a_page_document_protects_the_blob() {
    let cloud = MemoryTarget::default();
    let mut a = Device::new("a");
    notebook(&a.conn);
    let sha = attach(&a.conn, "x", b"x");
    a.connect(&cloud);
    a.sync(&cloud);
    // Drop the local row without recording a delete in the document.
    a.conn.execute("DELETE FROM attachments", []).unwrap();
    a.conn.execute("DELETE FROM sync_outbox", []).unwrap();
    assert!(live_attachment_shas(&a.conn).unwrap().contains(&sha), "the page document still has it");
    assert_eq!(a.sync_with(&cloud, gc(0, 0)).blobs_deleted, 0);
    assert!(blob_in_cloud(&cloud, &sha));
}

// ---- Cloud attachment cleanup: across devices (#56) ----

fn attachment_bytes(conn: &Connection, id: &str) -> Option<Vec<u8>> {
    let a = store::get_attachment(conn, id).unwrap()?;
    std::fs::read(a["path"].as_str().unwrap()).ok()
}

/// A and B in step, with `att1` (bytes `photo`) on A's segment s1.
fn two_devices_with_an_attachment(cloud: &dyn SyncTarget, photo: &[u8]) -> (Device, Device, String) {
    let (mut a, mut b) = (Device::new("a"), Device::new("b"));
    notebook(&a.conn);
    let sha = attach(&a.conn, "att1", photo);
    a.connect(cloud);
    b.connect(cloud);
    settle(&[&a, &b], cloud);
    assert_eq!(attachment_bytes(&b.conn, "att1").as_deref(), Some(photo));
    (a, b, sha)
}

// #56 AC1: deleted on A; once B has pulled the delete, B's cleanup keeps the
// blob through the grace period and removes it after.
#[test]
fn a_deleted_attachments_blob_goes_after_the_grace_period_not_before() {
    let cloud = MemoryTarget::default();
    let (a, b, sha) = two_devices_with_an_attachment(&cloud, b"photo");
    store::delete_attachment(&a.conn, "att1").unwrap();
    a.sync(&cloud);
    assert_eq!(b.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 0);
    assert!(store::get_attachment(&b.conn, "att1").unwrap().is_none(), "B pulled the delete");
    assert!(blob_in_cloud(&cloud, &sha), "inside the grace period");

    age_orphans(&b.conn, 30 * DAY);
    assert_eq!(b.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 1);
    assert!(!blob_in_cloud(&cloud, &sha));
    // A, which never ran the cleanup, is unaffected: nothing to re-upload.
    assert_eq!(a.sync(&cloud).blobs_uploaded, 0);
}

// #56 AC2: two attachments with the same contents share one blob; deleting
// one keeps it.
#[test]
fn a_blob_shared_by_two_attachments_stays_while_one_remains() {
    let cloud = MemoryTarget::default();
    let (a, b, sha) = two_devices_with_an_attachment(&cloud, b"same bytes");
    attach(&a.conn, "att2", b"same bytes");
    settle(&[&a, &b], &cloud);
    store::delete_attachment(&a.conn, "att1").unwrap();
    settle(&[&a, &b], &cloud);
    for d in [&a, &b] {
        assert_eq!(d.sync_with(&cloud, gc(0, 0)).blobs_deleted, 0);
        assert!(orphans(&d.conn).is_empty());
    }
    assert!(blob_in_cloud(&cloud, &sha));
    assert_eq!(attachment_bytes(&b.conn, "att2").as_deref(), Some(&b"same bytes"[..]));
}

// #56 AC3: a local attachment not pushed yet protects its blob, even if the
// documents say every attachment using it was deleted.
#[test]
fn an_unpushed_local_attachment_keeps_its_blob() {
    let cloud = MemoryTarget::default();
    let (a, b, sha) = two_devices_with_an_attachment(&cloud, b"photo");
    store::delete_attachment(&a.conn, "att1").unwrap();
    settle(&[&a, &b], &cloud);
    // B attaches the same file again; its cycle hasn't pushed it yet.
    attach(&b.conn, "att9", b"photo");
    let mut report = SyncReport::default();
    gc_blobs(&b.conn, &cloud, &BlobGcRules { grace_ms: 0, every_ms: 0 }, &mut report).unwrap();
    assert_eq!(report.blobs_deleted, 0);
    assert!(blob_in_cloud(&cloud, &sha));
    assert!(orphans(&b.conn).is_empty());
}

// #56 AC4: deleted on A while B edited it: the edit wins, the attachment
// comes back, and the cleanup forgets the blob (its timer starts over).
#[test]
fn an_attachment_restored_within_the_grace_period_keeps_its_blob_and_resets_the_timer() {
    let cloud = MemoryTarget::default();
    let (a, b, sha) = two_devices_with_an_attachment(&cloud, b"photo");
    store::delete_attachment(&a.conn, "att1").unwrap();
    a.sync_with(&cloud, gc(30 * DAY, 0));
    assert_eq!(orphans(&a.conn), std::slice::from_ref(&sha), "A noted the blob");
    age_orphans(&a.conn, 20 * DAY);

    b.conn.execute("UPDATE attachments SET file_name = 'renamed.png' WHERE id = 'att1'", []).unwrap();
    b.sync(&cloud);
    a.sync_with(&cloud, gc(30 * DAY, 0));
    assert!(store::get_attachment(&a.conn, "att1").unwrap().is_some(), "the edit beat the delete");
    assert!(orphans(&a.conn).is_empty(), "referenced again: the 20 days are forgotten");
    assert!(blob_in_cloud(&cloud, &sha));
    settle(&[&a, &b], &cloud);
    assert_eq!(attachment_bytes(&a.conn, "att1").as_deref(), Some(&b"photo"[..]), "A has the file again");
}

// #56 AC5: the blob was already deleted when a device that still has the
// file brings the attachment back: it uploads the file again and the other
// device downloads it.
#[test]
fn a_device_that_still_has_the_file_restores_a_deleted_blob() {
    let cloud = MemoryTarget::default();
    let (a, b, sha) = two_devices_with_an_attachment(&cloud, b"photo");
    // B goes quiet with the attachment. A deletes it and, 30 days on, its blob.
    store::delete_attachment(&a.conn, "att1").unwrap();
    a.sync_with(&cloud, gc(30 * DAY, 0));
    age_orphans(&a.conn, 30 * DAY);
    assert_eq!(a.sync_with(&cloud, gc(30 * DAY, 0)).blobs_deleted, 1);
    assert!(!blob_in_cloud(&cloud, &sha));

    // B edited the attachment while offline; its edit beats A's delete.
    b.conn.execute("UPDATE attachments SET file_name = 'kept.png' WHERE id = 'att1'", []).unwrap();
    let report = b.sync(&cloud);
    assert_eq!(report.blobs_uploaded, 1, "B still had the file and put it back");
    assert!(blob_in_cloud(&cloud, &sha));
    settle(&[&a, &b], &cloud);
    assert_eq!(attachment_bytes(&a.conn, "att1").as_deref(), Some(&b"photo"[..]));
    assert_eq!(dump(&a.conn), dump(&b.conn));
}
