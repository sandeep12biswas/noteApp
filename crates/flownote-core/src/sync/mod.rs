//! The sync engine (step S4): one sync cycle against a cloud folder.
//!
//! Cloud layout (everything except `vault.json` encrypted, see `crypto`):
//!
//! ```text
//! vault.json                                  key-derivation settings + check value
//! devices/<device id>/changes/<seq>.bundle.enc  that device's changes, numbered 1, 2, 3…
//! devices/<device id>/info.json.enc           its name and when it last synced
//! devices/<device id>/ack.json.enc            how far it has applied every other device
//! devices/<device id>/snapshot-<seq>.enc      its documents in full, as of its upload <seq> (S8)
//! blobs/<sha256>.enc                          attachment files, by content
//! ```
//!
//! Each device writes only under its own `devices/<id>/` folder (plus
//! content-addressed blobs, where two writers write identical bytes), so
//! plain cloud drives work without any locking. A cycle:
//!
//! 1. checks the vault is still the one this device joined;
//! 2. backs up the local database (first sync, then daily);
//! 3. **pulls**: applies every other device's new change files in order
//!    (`merge::apply_bundle`), each with its progress record in one
//!    transaction. A file that can't be read is quarantined and that
//!    device's later files wait behind it; a bundle that would delete many
//!    pages or segments is held until the user confirms;
//! 4. moves attachment files: uploads blobs other devices will need, and
//!    downloads the ones this device's attachments are missing;
//! 5. **pushes**: if this device made changes, uploads them as its next
//!    change file. A device's log on its own is always enough to apply: a
//!    bundle carries everything the device learned since its last upload.
//!    Changes it only received from others aren't re-uploaded — they're in
//!    their authors' logs;
//! 6. **compacts** its own log once it has grown (S8): writes a snapshot of
//!    its documents, checks it reads back, and deletes its own change files
//!    that the snapshot covers and every recently active device has applied.
//!    A device that is behind, or new, starts from the snapshot instead.
//! 7. **cleans up attachment files** (at most daily, #59): a blob that no
//!    live attachment record and no local attachment row refers to is
//!    noted, and deleted from the cloud once it has stayed unreferenced for
//!    the grace period (30 days). A device that still has the file uploads
//!    it again if the attachment comes back (step 4).

#[cfg(test)]
mod fake_clouds;
#[cfg(test)]
mod fake_http;
pub mod gdrive;
pub mod http;
pub mod oauth;
pub mod onedrive;
pub mod service;
mod target;
pub use target::{LocalFolderTarget, MemoryTarget, RemoteFile, SyncTarget};

use automerge::ChangeHash;
use base64::Engine as _;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;

use crate::crypto::{self, KdfParams, UnlockError, VaultKey};
use crate::store::{in_transaction, now_ms};
use crate::{crdt, merge, store};

pub const VAULT_PATH: &str = "vault.json";
const BUNDLE_FORMAT: u64 = 1;
const BACKUP_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const BACKUPS_KEPT: usize = 7;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

pub fn changes_path(device: &str, seq: u64) -> String {
    format!("devices/{device}/changes/{seq:010}.bundle.enc")
}

fn info_path(device: &str) -> String {
    format!("devices/{device}/info.json.enc")
}

fn ack_path(device: &str) -> String {
    format!("devices/{device}/ack.json.enc")
}

/// The upload number is in the name, so a listing shows what a snapshot
/// covers without downloading it.
fn snapshot_path(device: &str, seq: u64) -> String {
    format!("devices/{device}/snapshot-{seq:010}.enc")
}

/// `devices/<id>/snapshot-<seq>.enc` → `(id, seq)`.
fn parse_snapshot_path(path: &str) -> Option<(String, u64)> {
    let rest = path.strip_prefix("devices/")?;
    let (device, file) = rest.split_once('/')?;
    let seq = file.strip_prefix("snapshot-")?.strip_suffix(".enc")?.parse().ok()?;
    (!device.is_empty()).then(|| (device.to_string(), seq))
}

/// `devices/<id>/<file>` → `id`, for the per-device files other than change files.
fn device_of(path: &str, file: &str) -> Option<String> {
    let device = path.strip_prefix("devices/")?.strip_suffix(file)?.strip_suffix('/')?;
    (!device.contains('/') && !device.is_empty()).then(|| device.to_string())
}

fn blob_path(sha256: &str) -> String {
    format!("blobs/{sha256}.enc")
}

/// `devices/<id>/changes/<seq>.bundle.enc` → `(id, seq)`.
fn parse_changes_path(path: &str) -> Option<(String, u64)> {
    let rest = path.strip_prefix("devices/")?;
    let (device, file) = rest.split_once("/changes/")?;
    let seq = file.strip_suffix(".bundle.enc")?.parse().ok()?;
    (!device.contains('/')).then(|| (device.to_string(), seq))
}

// ------------------------------------------------------------------ vault

#[derive(Debug, PartialEq)]
pub enum ConnectError {
    WrongPassphrase,
    Other(String),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConnectError::WrongPassphrase => f.write_str("wrong passphrase"),
            ConnectError::Other(e) => f.write_str(e),
        }
    }
}

impl From<String> for ConnectError {
    fn from(e: String) -> Self {
        ConnectError::Other(e)
    }
}

pub(crate) fn read_vault(target: &dyn SyncTarget) -> Result<Option<Value>, String> {
    match target.get(VAULT_PATH)? {
        Some(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("vault.json is not valid: {e}")),
        None => Ok(None),
    }
}

/// Joins the cloud folder's vault with `passphrase` — or, on the first
/// device, creates it — and keeps the key in this device's database.
pub fn connect_vault(conn: &Connection, target: &dyn SyncTarget, passphrase: &str, params: KdfParams) -> Result<VaultKey, ConnectError> {
    let unlock = |vault: &Value| {
        crypto::unlock_vault(vault, passphrase).map_err(|e| match e {
            UnlockError::WrongPassphrase => ConnectError::WrongPassphrase,
            other => ConnectError::Other(other.to_string()),
        })
    };
    let (vault, key) = match read_vault(target)? {
        Some(vault) => {
            let key = unlock(&vault)?;
            (vault, key)
        }
        None => {
            let (vault, key) = crypto::create_vault(passphrase, params)?;
            target.put(VAULT_PATH, vault.to_string().as_bytes())?;
            // Another device may have created one at the same moment; the
            // one stored is the one everybody uses.
            match read_vault(target)? {
                Some(stored) if stored["vaultId"] == vault["vaultId"] => (vault, key),
                Some(stored) => {
                    let key = unlock(&stored)?;
                    (stored, key)
                }
                None => return Err(ConnectError::Other("vault.json disappeared right after it was written".into())),
            }
        }
    };
    crdt::device_id(conn)?;
    in_transaction(conn, || {
        let previous: Option<String> =
            conn.query_row("SELECT vault_id FROM sync_settings WHERE id = 1", [], |r| r.get(0)).map_err(err)?;
        if previous.is_some_and(|p| Some(p.as_str()) != vault["vaultId"].as_str()) {
            reset_for_new_vault(conn)?;
        }
        conn.execute(
            "UPDATE sync_settings SET vault_key = ?1, vault_id = ?2 WHERE id = 1",
            rusqlite::params![key.to_base64(), vault["vaultId"].as_str()],
        )
        .map_err(err)?;
        Ok(())
    })?;
    Ok(key)
}

/// Joining a different vault than before (another cloud, or the old cloud
/// folder was deleted and set up again): nothing there is this device's yet.
/// Numbering starts again at 1, other devices are forgotten, and every
/// document gets a change by this device so its next push uploads all of it
/// — including content it only received from devices that aren't in the new
/// vault, which its own log must now carry. Local notes are untouched.
fn reset_for_new_vault(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "UPDATE sync_settings SET upload_seq = 0, last_sync_at = NULL, snapshot_seq = 0, compacted_at = NULL,
           blobs_gc_at = NULL WHERE id = 1;
         DELETE FROM sync_peers;
         DELETE FROM sync_quarantine;
         DELETE FROM sync_blob_orphans;
         UPDATE crdt_docs SET synced_heads = '[]';",
    )
    .map_err(err)?;
    let actor = crdt::device_actor(conn)?;
    let ids: Vec<String> = conn
        .prepare("SELECT doc_id FROM crdt_docs")
        .map_err(err)?
        .query_map([], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    for id in ids {
        let Some(mut doc) = crdt::load_doc(conn, &id)? else { continue };
        doc.set_actor(actor.clone());
        doc.empty_change(automerge::transaction::CommitOptions::default().with_time(now_ms()));
        crdt::store_doc(conn, &id, &mut doc)?;
    }
    Ok(())
}

/// The key saved by `connect_vault`, if this device has joined a vault.
pub fn stored_vault_key(conn: &Connection) -> Result<Option<VaultKey>, String> {
    let text: Option<String> = conn
        .query_row("SELECT vault_key FROM sync_settings WHERE id = 1", [], |r| r.get(0))
        .optional()
        .map_err(err)?
        .flatten();
    text.map(|t| VaultKey::from_base64(&t)).transpose()
}

fn check_vault(conn: &Connection, target: &dyn SyncTarget) -> Result<(), String> {
    let joined: Option<String> =
        conn.query_row("SELECT vault_id FROM sync_settings WHERE id = 1", [], |r| r.get(0)).optional().map_err(err)?.flatten();
    let Some(joined) = joined else { return Err("this device hasn't joined a sync vault yet".into()) };
    match read_vault(target)? {
        None => Err("The cloud folder no longer has FlowNote's vault.json (was the folder deleted?). Sync is paused so nothing is lost.".into()),
        Some(vault) if vault["vaultId"].as_str() != Some(joined.as_str()) => {
            Err("The cloud folder now holds a different FlowNote vault. Sync is paused so nothing is lost.".into())
        }
        Some(_) => Ok(()),
    }
}

// ---------------------------------------------------------------- report

#[derive(Debug, Default, Clone)]
pub struct SyncOptions {
    /// Set after the user confirmed a held-back mass delete.
    pub allow_mass_delete: bool,
    /// Shown to the user's other devices.
    pub device_name: String,
    /// Write this device's info file (name, last sync) even with nothing to
    /// upload, and re-read every other device's: so a device that only
    /// reads still shows up, and renames reach the others.
    pub announce: bool,
    /// When to compact this device's own log; `None` never does.
    pub compact: Option<CompactRules>,
    /// When to delete unreferenced attachment files; `None` never does.
    pub gc_blobs: Option<BlobGcRules>,
}

/// When unreferenced attachment files (`blobs/`) are deleted (#59).
#[derive(Debug, Clone)]
pub struct BlobGcRules {
    /// How long a blob must stay unreferenced, as seen by this device,
    /// before it's deleted: long enough for an attachment that comes back
    /// (undo, another device's edit beating the delete, a device that was
    /// offline) to be seen first.
    pub grace_ms: i64,
    /// How often to look.
    pub every_ms: i64,
}

impl Default for BlobGcRules {
    fn default() -> Self {
        BlobGcRules { grace_ms: 30 * 24 * 60 * 60 * 1000, every_ms: 24 * 60 * 60 * 1000 }
    }
}

/// When a device compacts its log (S8).
#[derive(Debug, Clone)]
pub struct CompactRules {
    /// A new snapshot once this many change files were uploaded since the last one…
    pub after_files: usize,
    /// …or this many bytes of them.
    pub after_bytes: u64,
    /// A device whose ack is older than this doesn't hold deletion back (a
    /// lost or retired device). It can still catch up from the snapshot.
    pub stale_ack_ms: i64,
    /// How soon a deletion that a lagging device held back is tried again.
    pub retry_ms: i64,
}

impl Default for CompactRules {
    fn default() -> Self {
        CompactRules {
            after_files: 50,
            after_bytes: 8 * 1024 * 1024,
            stale_ack_ms: 90 * 24 * 60 * 60 * 1000,
            retry_ms: 24 * 60 * 60 * 1000,
        }
    }
}

/// A bundle held back because it would delete a lot at once.
#[derive(Debug, Clone, PartialEq)]
pub struct MassDelete {
    pub device: String,
    pub seq: u64,
    pub pages_deleted: usize,
    pub pages_total: usize,
    pub segments_deleted: usize,
    pub segments_total: usize,
}

#[derive(Debug, Default)]
pub struct SyncReport {
    /// Number of this device's change file uploaded, if any.
    pub uploaded: Option<u64>,
    /// Change files applied, as `(device, seq)`.
    pub applied: Vec<(String, u64)>,
    pub changed_docs: Vec<String>,
    pub restored: Vec<String>,
    pub conflict_copies: Vec<String>,
    pub blobs_uploaded: usize,
    pub blobs_downloaded: usize,
    /// Files that couldn't be read this cycle.
    pub quarantined: Vec<String>,
    /// Change files that can't be applied yet (an earlier file or another
    /// device's changes they build on are missing).
    pub waiting: Vec<String>,
    pub held_back: Option<MassDelete>,
    /// Upload number this cycle's new snapshot covers, if it wrote one.
    pub snapshot: Option<u64>,
    /// This device's own change files deleted by compaction.
    pub compacted: usize,
    /// Other devices whose snapshot was applied (they had compacted).
    pub snapshots_applied: Vec<String>,
    /// Unreferenced attachment files deleted from the cloud.
    pub blobs_deleted: usize,
}

// ------------------------------------------------------------------ cycle

/// Runs one sync cycle. On error nothing half-applied is left behind (each
/// applied change file is its own transaction), and the error is also
/// recorded in `sync_settings.last_error`.
pub fn sync_once(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, options: &SyncOptions) -> Result<SyncReport, String> {
    let result = run_cycle(conn, target, key, options);
    let (at, error) = match &result {
        Ok(_) => (Some(now_ms()), None),
        Err(e) => (None, Some(e.clone())),
    };
    conn.execute(
        "UPDATE sync_settings SET last_sync_at = COALESCE(?1, last_sync_at), last_error = ?2 WHERE id = 1",
        rusqlite::params![at, error],
    )
    .map_err(err)?;
    result
}

fn run_cycle(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, options: &SyncOptions) -> Result<SyncReport, String> {
    let me = crdt::device_id(conn)?;
    check_vault(conn, target)?;
    backup_if_due(conn)?;

    let first_sync: bool = conn
        .query_row("SELECT last_sync_at IS NULL FROM sync_settings WHERE id = 1", [], |r| r.get(0))
        .map_err(err)?;
    if first_sync {
        // Notes written before sync was ever on aren't in any document yet.
        crdt::bootstrap(conn)?;
    }

    let mut report = SyncReport::default();
    let device_files = target.list("devices/")?;
    pull(conn, target, key, &me, &device_files, options, &mut report)?;
    sync_blobs(conn, target, key, &mut report)?;
    push(conn, target, key, &me, &device_files, options, &mut report)?;
    if report.uploaded.is_none() && options.announce {
        write_info(target, key, &me, &options.device_name)?;
    }
    if !report.applied.is_empty() {
        write_ack(conn, target, key, &me)?;
    }
    if let Some(rules) = &options.compact {
        compact(conn, target, key, &me, rules, &mut report)?;
    }
    if let Some(rules) = &options.gc_blobs {
        gc_blobs(conn, target, rules, &mut report)?;
    }
    Ok(report)
}

fn quarantine(conn: &Connection, path: &str, error: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_quarantine (path, error, at) VALUES (?1, ?2, ?3)
         ON CONFLICT(path) DO UPDATE SET error = excluded.error, at = excluded.at",
        rusqlite::params![path, error, now_ms()],
    )
    .map_err(err)?;
    Ok(())
}

fn release_quarantine(conn: &Connection, path: &str) -> Result<(), String> {
    conn.execute("DELETE FROM sync_quarantine WHERE path = ?1", [path]).map_err(err)?;
    Ok(())
}

/// Downloads, decrypts and decodes one change file.
type Docs = Vec<(String, Vec<u8>)>;

/// Reads a change file or snapshot of `device`: its upload number and documents.
fn fetch_sealed(target: &dyn SyncTarget, key: &VaultKey, path: &str, device: &str) -> Result<(u64, Docs), String> {
    let sealed = target.get(path)?.ok_or_else(|| format!("{path} disappeared"))?;
    let plain = crypto::open(key, path, &sealed)?;
    let bundle: Value = serde_json::from_slice(&plain).map_err(|e| format!("{path}: {e}"))?;
    if bundle["format"].as_u64() != Some(BUNDLE_FORMAT) {
        return Err(format!("{path}: unsupported bundle format (made by a newer FlowNote?)"));
    }
    if bundle["device"].as_str() != Some(device) {
        return Err(format!("{path}: contents don't match the file name"));
    }
    let seq = bundle["seq"].as_u64().ok_or_else(|| format!("{path}: no upload number"))?;
    let docs = bundle["docs"].as_object().ok_or_else(|| format!("{path}: no docs"))?;
    let docs = docs
        .iter()
        .map(|(doc_id, bytes)| {
            let bytes = bytes.as_str().and_then(|s| b64().decode(s).ok()).ok_or_else(|| format!("{path}: bad data for {doc_id}"))?;
            Ok((doc_id.clone(), bytes))
        })
        .collect::<Result<_, String>>()?;
    Ok((seq, docs))
}

fn fetch_bundle(target: &dyn SyncTarget, key: &VaultKey, path: &str, device: &str, seq: u64) -> Result<Docs, String> {
    let (found, docs) = fetch_sealed(target, key, path, device)?;
    if found != seq {
        return Err(format!("{path}: contents don't match the file name"));
    }
    Ok(docs)
}

enum ApplyFailure {
    MissingDependencies,
    MassDelete(MassDelete),
    Other(String),
}

fn ids(conn: &Connection, sql: &str) -> Result<BTreeSet<String>, String> {
    conn.prepare(sql).map_err(err)?.query_map([], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)
}

/// Applies one change file and records it as applied, in one transaction.
fn apply_change_file(
    conn: &Connection,
    device: &str,
    seq: u64,
    bundle: &[(String, Vec<u8>)],
    options: &SyncOptions,
) -> Result<merge::ApplyOutcome, ApplyFailure> {
    let mut held = None;
    let result = in_transaction(conn, || {
        let pages_before = ids(conn, "SELECT id FROM pages")?;
        let segments_before = ids(conn, "SELECT id FROM segments")?;
        let outcome = merge::apply_bundle(conn, bundle)?;
        let pages_deleted = pages_before.difference(&ids(conn, "SELECT id FROM pages")?).count();
        let segments_deleted = segments_before.difference(&ids(conn, "SELECT id FROM segments")?).count();
        let too_many = (pages_deleted >= 5 && (pages_deleted * 5 > pages_before.len() || pages_deleted > 50))
            || (segments_deleted >= 20 && segments_deleted * 2 > segments_before.len());
        if too_many && !options.allow_mass_delete {
            held = Some(MassDelete {
                device: device.to_string(),
                seq,
                pages_deleted,
                pages_total: pages_before.len(),
                segments_deleted,
                segments_total: segments_before.len(),
            });
            return Err("held back: mass delete".into());
        }
        conn.execute(
            "INSERT INTO sync_peers (device_id, applied_seq, last_seen_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(device_id) DO UPDATE SET applied_seq = excluded.applied_seq, last_seen_at = excluded.last_seen_at",
            rusqlite::params![device, seq as i64, now_ms()],
        )
        .map_err(err)?;
        Ok(outcome)
    });
    match result {
        Ok(outcome) => Ok(outcome),
        Err(_) if held.is_some() => Err(ApplyFailure::MassDelete(held.unwrap())),
        Err(e) if e.starts_with(merge::MISSING_DEPENDENCIES) => Err(ApplyFailure::MissingDependencies),
        Err(e) => Err(ApplyFailure::Other(e)),
    }
}

fn applied_seq(conn: &Connection, device: &str) -> Result<u64, String> {
    let seq: Option<i64> =
        conn.query_row("SELECT applied_seq FROM sync_peers WHERE device_id = ?1", [device], |r| r.get(0)).optional().map_err(err)?;
    Ok(seq.unwrap_or(0) as u64)
}

#[allow(clippy::too_many_arguments)]
fn pull(
    conn: &Connection,
    target: &dyn SyncTarget,
    key: &VaultKey,
    me: &str,
    device_files: &[RemoteFile],
    options: &SyncOptions,
    report: &mut SyncReport,
) -> Result<(), String> {
    // Each other device's change files newer than what's applied, in order.
    let mut queues: BTreeMap<String, Vec<(u64, String)>> = BTreeMap::new();
    for file in device_files {
        if let Some((device, seq)) = parse_changes_path(&file.path)
            && device != me
        {
            queues.entry(device).or_default().push((seq, file.path.clone()));
        }
    }
    // Devices that announced themselves without uploading anything yet.
    for file in device_files {
        if let Some(device) = device_of(&file.path, "info.json.enc")
            && device != me
            && !queues.contains_key(&device)
        {
            remember_peer(conn, target, key, &device, options.announce)?;
        }
    }
    // Each device's newest snapshot (normally its only one).
    let mut snapshots: BTreeMap<String, u64> = BTreeMap::new();
    for (device, seq) in device_files.iter().filter_map(|f| parse_snapshot_path(&f.path)) {
        if device != me {
            let newest = snapshots.entry(device.clone()).or_insert(seq);
            *newest = (*newest).max(seq);
            queues.entry(device).or_default(); // even if all its change files were compacted away
        }
    }
    let mut blocked: BTreeSet<String> = BTreeSet::new();
    for (device, queue) in queues.iter_mut() {
        let applied = applied_seq(conn, device)?;
        queue.retain(|(seq, _)| *seq > applied);
        queue.sort();

        // Start from the device's snapshot when it covers something not yet
        // applied and either this device has applied nothing of it (faster
        // than every file) or the next file it needs was compacted away
        // (the only way on).
        let next_missing = queue.first().map(|(seq, _)| *seq) != Some(applied + 1);
        let use_snapshot = snapshots.get(device).filter(|seq| **seq > applied && (applied == 0 || next_missing)).copied();
        remember_peer(conn, target, key, device, options.announce || !queue.is_empty() || use_snapshot.is_some())?;
        if let Some(snapshot_seq) = use_snapshot {
            let path = snapshot_path(device, snapshot_seq);
            match fetch_sealed(target, key, &path, device) {
                Ok((seq, docs)) if seq == snapshot_seq => {
                    release_quarantine(conn, &path)?;
                    match apply_change_file(conn, device, seq, &docs, options) {
                        Ok(outcome) => {
                            // Counts as applied (and is acked) like a change file.
                            report.applied.push((device.clone(), seq));
                            report.snapshots_applied.push(device.clone());
                            merge_outcome(report, outcome);
                            queue.retain(|(s, _)| *s > seq);
                        }
                        Err(ApplyFailure::MassDelete(held)) => {
                            report.held_back = Some(held);
                            blocked.insert(device.clone());
                        }
                        Err(ApplyFailure::MissingDependencies) => {
                            blocked.insert(device.clone()); // can't happen for full saves; wait, don't fail
                        }
                        Err(ApplyFailure::Other(e)) => return Err(e),
                    }
                }
                Ok(_) => {
                    let e = format!("{path}: contents don't match the file name");
                    quarantine(conn, &path, &e)?;
                    report.quarantined.push(path);
                    blocked.insert(device.clone());
                }
                Err(e) => {
                    quarantine(conn, &path, &e)?;
                    report.quarantined.push(path);
                    blocked.insert(device.clone());
                }
            }
        }
    }

    // Round-robin over devices, so a bundle that builds on another device's
    // changes waits until those are applied.
    let mut fetched: HashMap<String, Docs> = HashMap::new();
    loop {
        let mut progress = false;
        for (device, queue) in queues.iter_mut() {
            if blocked.contains(device) {
                continue;
            }
            while let Some((seq, path)) = queue.first().cloned() {
                if seq != applied_seq(conn, device)? + 1 {
                    blocked.insert(device.clone()); // a file is missing in between
                    break;
                }
                if !fetched.contains_key(&path) {
                    match fetch_bundle(target, key, &path, device, seq) {
                        Ok(bundle) => {
                            release_quarantine(conn, &path)?;
                            fetched.insert(path.clone(), bundle);
                        }
                        Err(e) => {
                            quarantine(conn, &path, &e)?;
                            report.quarantined.push(path);
                            blocked.insert(device.clone());
                            break;
                        }
                    }
                }
                match apply_change_file(conn, device, seq, &fetched[&path], options) {
                    Ok(outcome) => {
                        report.applied.push((device.clone(), seq));
                        merge_outcome(report, outcome);
                        queue.remove(0);
                        progress = true;
                    }
                    Err(ApplyFailure::MissingDependencies) => break,
                    Err(ApplyFailure::MassDelete(held)) => {
                        report.held_back = Some(held);
                        blocked.insert(device.clone());
                        break;
                    }
                    Err(ApplyFailure::Other(e)) => return Err(e),
                }
            }
        }
        if !progress {
            break;
        }
    }
    report.waiting = queues.values().flatten().map(|(_, path)| path.clone()).filter(|p| !report.quarantined.contains(p)).collect();
    Ok(())
}

fn merge_outcome(report: &mut SyncReport, outcome: merge::ApplyOutcome) {
    for doc in outcome.changed_docs {
        if !report.changed_docs.contains(&doc) {
            report.changed_docs.push(doc);
        }
    }
    report.restored.extend(outcome.restored);
    report.conflict_copies.extend(outcome.conflict_copies);
}

/// Records another device's name and last sync from its info file: the
/// first time it's seen, and again when `refresh` (it uploaded something
/// new, or this is an announce cycle) — so renames reach this device.
fn remember_peer(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, device: &str, refresh: bool) -> Result<(), String> {
    let known: bool = conn
        .query_row("SELECT name IS NOT NULL FROM sync_peers WHERE device_id = ?1", [device], |r| r.get(0))
        .optional()
        .map_err(err)?
        .unwrap_or(false);
    if known && !refresh {
        return Ok(());
    }
    let path = info_path(device);
    let Some(sealed) = target.get(&path)? else { return Ok(()) };
    let Ok(plain) = crypto::open(key, &path, &sealed) else { return Ok(()) };
    let info = serde_json::from_slice::<Value>(&plain).unwrap_or(Value::Null);
    let name = info["name"].as_str().map(str::to_string);
    let seen = info["lastSyncAt"].as_i64();
    conn.execute(
        "INSERT INTO sync_peers (device_id, name, last_seen_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(device_id) DO UPDATE SET name = COALESCE(excluded.name, name),
           last_seen_at = MAX(COALESCE(excluded.last_seen_at, 0), COALESCE(last_seen_at, 0))",
        rusqlite::params![device, name, seen],
    )
    .map_err(err)?;
    Ok(())
}

/// This device's name and when it last synced, for its other devices.
fn write_info(target: &dyn SyncTarget, key: &VaultKey, me: &str, name: &str) -> Result<(), String> {
    let path = info_path(me);
    let info = json!({ "name": name, "lastSyncAt": now_ms() });
    target.put(&path, &crypto::seal(key, &path, info.to_string().as_bytes())?)
}

fn parse_heads(text: &str) -> Vec<ChangeHash> {
    serde_json::from_str::<Vec<String>>(text).unwrap_or_default().iter().filter_map(|h| h.parse().ok()).collect()
}

fn heads_json(heads: &[ChangeHash]) -> String {
    serde_json::to_string(&heads.iter().map(|h| h.to_string()).collect::<Vec<_>>()).unwrap_or_else(|_| "[]".into())
}

#[allow(clippy::too_many_arguments)]
fn push(
    conn: &Connection,
    target: &dyn SyncTarget,
    key: &VaultKey,
    me: &str,
    device_files: &[RemoteFile],
    options: &SyncOptions,
    report: &mut SyncReport,
) -> Result<(), String> {
    crdt::reconcile_dirty(conn)?;
    let actor = crdt::device_actor(conn)?;
    let docs: Vec<(String, String)> = conn
        .prepare("SELECT doc_id, synced_heads FROM crdt_docs ORDER BY doc_id")
        .map_err(err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;

    let mut upload: Vec<(String, Vec<u8>, Vec<ChangeHash>)> = Vec::new();
    let mut caught_up: Vec<(String, Vec<ChangeHash>)> = Vec::new();
    for (doc_id, synced) in docs {
        let synced = parse_heads(&synced);
        let Some(mut doc) = crdt::load_doc(conn, &doc_id)? else { continue };
        let heads = doc.get_heads();
        if heads.iter().collect::<BTreeSet<_>>() == synced.iter().collect::<BTreeSet<_>>() {
            continue;
        }
        if doc.get_changes(&synced).iter().any(|c| c.actor_id() == &actor) {
            let bytes = if synced.is_empty() { doc.save() } else { doc.save_after(&synced) };
            upload.push((doc_id, bytes, heads));
        } else {
            caught_up.push((doc_id, heads)); // only others' changes: nothing to share
        }
    }

    if !upload.is_empty() {
        // Never reuse a number already in the cloud — if the last upload
        // succeeded but recording it didn't, its file is there and other
        // devices may have applied it.
        let remote_max = device_files
            .iter()
            .filter_map(|f| parse_changes_path(&f.path))
            .filter(|(device, _)| device == me)
            .map(|(_, seq)| seq)
            .max()
            .unwrap_or(0);
        let recorded: i64 = conn.query_row("SELECT upload_seq FROM sync_settings WHERE id = 1", [], |r| r.get(0)).map_err(err)?;
        let seq = remote_max.max(recorded as u64) + 1;
        let path = changes_path(me, seq);
        let docs: serde_json::Map<String, Value> =
            upload.iter().map(|(id, bytes, _)| (id.clone(), Value::from(b64().encode(bytes)))).collect();
        let bundle = json!({ "format": BUNDLE_FORMAT, "device": me, "seq": seq, "docs": docs });
        // Info file (name, last sync) first: a device that pulls between the
        // two writes would otherwise apply this change with the old info and
        // only refresh it on its next announce cycle — a rename could show
        // the old name until then.
        write_info(target, key, me, &options.device_name)?;
        target.put(&path, &crypto::seal(key, &path, bundle.to_string().as_bytes())?)?;

        in_transaction(conn, || {
            conn.execute("UPDATE sync_settings SET upload_seq = ?1 WHERE id = 1", [seq as i64]).map_err(err)?;
            for (doc_id, _, heads) in &upload {
                conn.execute("UPDATE crdt_docs SET synced_heads = ?1 WHERE doc_id = ?2", rusqlite::params![heads_json(heads), doc_id])
                    .map_err(err)?;
            }
            Ok(())
        })?;
        report.uploaded = Some(seq);
    }
    for (doc_id, heads) in caught_up {
        conn.execute("UPDATE crdt_docs SET synced_heads = ?1 WHERE doc_id = ?2", rusqlite::params![heads_json(&heads), doc_id])
            .map_err(err)?;
    }
    Ok(())
}

fn write_ack(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, me: &str) -> Result<(), String> {
    let applied: serde_json::Map<String, Value> = conn
        .prepare("SELECT device_id, applied_seq FROM sync_peers ORDER BY device_id")
        .map_err(err)?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, Value::from(r.get::<_, i64>(1)?))))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    let path = ack_path(me);
    let ack = json!({ "applied": applied, "at": now_ms() });
    target.put(&path, &crypto::seal(key, &path, ack.to_string().as_bytes())?)
}

// ------------------------------------------------------------- compaction

/// Compacts this device's own log when it has grown (see [`CompactRules`]).
/// Writes the snapshot and checks it reads back before deleting anything,
/// and deletes only change files the snapshot covers that every recently
/// active device has applied — others still find what they need, in the
/// remaining files or the snapshot.
fn compact(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, me: &str, rules: &CompactRules, report: &mut SyncReport) -> Result<(), String> {
    let (upload_seq, snapshot_seq, compacted_at): (i64, i64, Option<i64>) = conn
        .query_row("SELECT upload_seq, snapshot_seq, compacted_at FROM sync_settings WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(err)?;
    let (upload_seq, mut snapshot_seq) = (upload_seq as u64, snapshot_seq as u64);
    // Listed again: this cycle's own upload is in it.
    let files = target.list(&format!("devices/{me}/"))?;
    let own: Vec<(u64, u64, String)> = files
        .iter()
        .filter_map(|f| parse_changes_path(&f.path).filter(|(d, _)| d == me).map(|(_, seq)| (seq, f.size, f.path.clone())))
        .collect();

    let since: Vec<&(u64, u64, String)> = own.iter().filter(|(seq, _, _)| *seq > snapshot_seq).collect();
    let bytes_since: u64 = since.iter().map(|(_, size, _)| size).sum();
    let mut wrote = false;
    if upload_seq > snapshot_seq && (since.len() >= rules.after_files || bytes_since >= rules.after_bytes) {
        write_snapshot(conn, target, key, me, upload_seq)?;
        conn.execute("UPDATE sync_settings SET snapshot_seq = ?1 WHERE id = 1", [upload_seq as i64]).map_err(err)?;
        // The new one reads back, so older ones are no longer needed.
        for (device, seq) in files.iter().filter_map(|f| parse_snapshot_path(&f.path)) {
            if device == me && seq < upload_seq {
                target.delete(&snapshot_path(me, seq))?;
            }
        }
        snapshot_seq = upload_seq;
        report.snapshot = Some(upload_seq);
        wrote = true;
    }

    let covered: Vec<&(u64, u64, String)> = own.iter().filter(|(seq, _, _)| *seq <= snapshot_seq).collect();
    let retry_due = compacted_at.is_none_or(|at| now_ms() - at >= rules.retry_ms);
    if covered.is_empty() || !(wrote || retry_due) {
        return Ok(());
    }
    let bound = applied_by_everyone(target, key, me, &files_of_peers(target)?, rules)?.min(snapshot_seq);
    for (seq, _, path) in covered {
        if *seq <= bound {
            target.delete(path)?;
            report.compacted += 1;
        }
    }
    conn.execute("UPDATE sync_settings SET compacted_at = ?1 WHERE id = 1", [now_ms()]).map_err(err)?;
    Ok(())
}

fn files_of_peers(target: &dyn SyncTarget) -> Result<Vec<RemoteFile>, String> {
    target.list("devices/")
}

/// Writes `devices/<me>/snapshot.enc` — every document in full, as of
/// upload `seq` — and reads it back: a snapshot that doesn't decrypt or
/// load is an error, and nothing gets deleted.
fn write_snapshot(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, me: &str, seq: u64) -> Result<(), String> {
    let docs: Vec<(String, Vec<u8>)> = conn
        .prepare("SELECT doc_id, bytes FROM crdt_docs ORDER BY doc_id")
        .map_err(err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    let map: serde_json::Map<String, Value> = docs.iter().map(|(id, bytes)| (id.clone(), Value::from(b64().encode(bytes)))).collect();
    let snapshot = json!({ "format": BUNDLE_FORMAT, "kind": "snapshot", "device": me, "seq": seq, "docs": map });
    let path = snapshot_path(me, seq);
    target.put(&path, &crypto::seal(key, &path, snapshot.to_string().as_bytes())?)?;

    let (found, read) = fetch_sealed(target, key, &path, me).map_err(|e| format!("the new snapshot doesn't read back: {e}"))?;
    if found != seq || read.len() != docs.len() {
        return Err("the new snapshot doesn't read back as written".into());
    }
    for (id, bytes) in &read {
        automerge::AutoCommit::load(bytes).map_err(|e| format!("the new snapshot's {id} doesn't load: {e}"))?;
    }
    Ok(())
}

/// The highest of this device's upload numbers that every recently active
/// device has applied (from their ack files). An ack older than
/// `stale_ack_ms`, or one that can't be read, doesn't count.
fn applied_by_everyone(target: &dyn SyncTarget, key: &VaultKey, me: &str, files: &[RemoteFile], rules: &CompactRules) -> Result<u64, String> {
    let mut bound = u64::MAX;
    for device in files.iter().filter_map(|f| device_of(&f.path, "ack.json.enc")).filter(|d| d != me) {
        let path = ack_path(&device);
        let Some(sealed) = target.get(&path)? else { continue };
        let Ok(plain) = crypto::open(key, &path, &sealed) else { continue };
        let Ok(ack) = serde_json::from_slice::<Value>(&plain) else { continue };
        if ack["at"].as_i64().is_some_and(|at| now_ms() - at > rules.stale_ack_ms) {
            continue;
        }
        bound = bound.min(ack["applied"][me].as_u64().unwrap_or(0));
    }
    Ok(bound)
}

// ------------------------------------------------------------ attachments

fn sync_blobs(conn: &Connection, target: &dyn SyncTarget, key: &VaultKey, report: &mut SyncReport) -> Result<(), String> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM attachments", [], |r| r.get(0)).map_err(err)?;
    if count == 0 {
        return Ok(());
    }
    let dir = store::attachments_dir(conn)?;

    // Attachments saved before hashes were recorded get theirs now (the
    // update is queued for the next push like any other write).
    let unhashed: Vec<(String, String)> = conn
        .prepare("SELECT id, relative_path FROM attachments WHERE sha256 IS NULL")
        .map_err(err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    for (id, rel) in unhashed {
        if let Ok(bytes) = std::fs::read(dir.join(&rel)) {
            conn.execute("UPDATE attachments SET sha256 = ?1 WHERE id = ?2", rusqlite::params![store::sha256_hex(&bytes), id])
                .map_err(err)?;
        }
    }

    let mut remote: BTreeSet<String> = target
        .list("blobs/")?
        .into_iter()
        .filter_map(|f| f.path.strip_prefix("blobs/").and_then(|p| p.strip_suffix(".enc")).map(str::to_string))
        .collect();
    let rows: Vec<(String, String)> = conn
        .prepare("SELECT sha256, relative_path FROM attachments WHERE sha256 IS NOT NULL ORDER BY id")
        .map_err(err)?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;

    for (sha, rel) in &rows {
        let local: PathBuf = dir.join(rel);
        if local.exists() {
            if !remote.contains(sha) {
                let bytes = std::fs::read(&local).map_err(err)?;
                let path = blob_path(sha);
                target.put(&path, &crypto::seal(key, &path, &bytes)?)?;
                remote.insert(sha.clone());
                report.blobs_uploaded += 1;
            }
        } else if remote.contains(sha) {
            let path = blob_path(sha);
            let downloaded = target
                .get(&path)?
                .ok_or_else(|| format!("{path} disappeared"))
                .and_then(|sealed| crypto::open(key, &path, &sealed))
                .and_then(|bytes| {
                    if store::sha256_hex(&bytes) == *sha { Ok(bytes) } else { Err(format!("{path}: contents don't match its hash")) }
                });
            match downloaded {
                Ok(bytes) => {
                    let tmp = dir.join(format!("{rel}.flownote-tmp"));
                    std::fs::write(&tmp, &bytes).and_then(|_| std::fs::rename(&tmp, &local)).map_err(err)?;
                    release_quarantine(conn, &path)?;
                    report.blobs_downloaded += 1;
                }
                Err(e) => {
                    quarantine(conn, &path, &e)?;
                    report.quarantined.push(path);
                }
            }
        }
    }
    Ok(())
}

/// The sha256 of every attachment still in use: a live `attachments` record
/// in any page document, or a local attachment row (which also covers ones
/// not pushed yet).
fn live_attachment_shas(conn: &Connection) -> Result<BTreeSet<String>, String> {
    let mut shas: BTreeSet<String> = conn
        .prepare("SELECT sha256 FROM attachments WHERE sha256 IS NOT NULL")
        .map_err(err)?
        .query_map([], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    let page_docs: Vec<String> = conn
        .prepare("SELECT doc_id FROM crdt_docs WHERE doc_id LIKE 'page:%'")
        .map_err(err)?
        .query_map([], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    for doc_id in page_docs {
        let Some(doc) = crdt::load_doc(conn, &doc_id)? else { continue };
        for record in crdt::live_records(&doc, "attachments")?.values() {
            if let Some(sha) = record["sha256"].as_str() {
                shas.insert(sha.to_string());
            }
        }
    }
    Ok(shas)
}

/// Step 7: deletes attachment files nothing has referred to for
/// `grace_ms`. Every device does this independently; two deleting one blob
/// is fine (deletes are idempotent, #55). A delete that fails is retried on
/// the next run rather than failing the cycle.
fn gc_blobs(conn: &Connection, target: &dyn SyncTarget, rules: &BlobGcRules, report: &mut SyncReport) -> Result<(), String> {
    let now = now_ms();
    let last: Option<i64> = conn.query_row("SELECT blobs_gc_at FROM sync_settings WHERE id = 1", [], |r| r.get(0)).map_err(err)?;
    if last.is_some_and(|t| now - t < rules.every_ms) {
        return Ok(());
    }
    let remote: BTreeSet<String> = target
        .list("blobs/")?
        .into_iter()
        .filter_map(|f| f.path.strip_prefix("blobs/").and_then(|p| p.strip_suffix(".enc")).map(str::to_string))
        .collect();
    let referenced = live_attachment_shas(conn)?;

    in_transaction(conn, || {
        let known: Vec<String> = conn
            .prepare("SELECT sha256 FROM sync_blob_orphans")
            .map_err(err)?
            .query_map([], |r| r.get(0))
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        // Referenced again (the timer starts over if it's dropped later), or
        // already gone from the cloud.
        for sha in known.iter().filter(|s| referenced.contains(*s) || !remote.contains(*s)) {
            conn.execute("DELETE FROM sync_blob_orphans WHERE sha256 = ?1", [sha]).map_err(err)?;
        }
        for sha in remote.difference(&referenced) {
            conn.execute("INSERT OR IGNORE INTO sync_blob_orphans (sha256, since) VALUES (?1, ?2)", rusqlite::params![sha, now])
                .map_err(err)?;
        }
        Ok(())
    })?;

    let due: Vec<String> = conn
        .prepare("SELECT sha256 FROM sync_blob_orphans WHERE ?1 - since >= ?2 ORDER BY sha256")
        .map_err(err)?
        .query_map(rusqlite::params![now, rules.grace_ms], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<_, _>>()
        .map_err(err)?;
    for sha in due {
        if target.delete(&blob_path(&sha)).is_ok() {
            conn.execute("DELETE FROM sync_blob_orphans WHERE sha256 = ?1", [&sha]).map_err(err)?;
            report.blobs_deleted += 1;
        }
    }
    conn.execute("UPDATE sync_settings SET blobs_gc_at = ?1 WHERE id = 1", [now]).map_err(err)?;
    Ok(())
}

// ---------------------------------------------------------------- backups

/// Copies the database to `backups/` next to it before the first sync and
/// then at most daily, keeping the newest few. A backup restored onto a
/// *different* device must not keep this device's id (sync_settings) — see
/// `crdt::device_id`.
fn backup_if_due(conn: &Connection) -> Result<(), String> {
    let Some(db_path) = conn.path().filter(|p| !p.is_empty()) else { return Ok(()) };
    let last: Option<i64> =
        conn.query_row("SELECT last_backup_at FROM sync_settings WHERE id = 1", [], |r| r.get(0)).map_err(err)?;
    let now = now_ms();
    if last.is_some_and(|t| now - t < BACKUP_INTERVAL_MS) {
        return Ok(());
    }
    let dir = std::path::Path::new(db_path).parent().ok_or("database path has no parent directory")?.join("backups");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let file = dir.join(format!("flownote-{now}.sqlite3"));
    conn.execute("VACUUM INTO ?1", [file.to_string_lossy()]).map_err(|e| format!("backup failed: {e}"))?;

    let mut backups: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(err)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("flownote-")))
        .collect();
    backups.sort();
    while backups.len() > BACKUPS_KEPT {
        let _ = std::fs::remove_file(backups.remove(0));
    }
    conn.execute("UPDATE sync_settings SET last_backup_at = ?1 WHERE id = 1", [now]).map_err(err)?;
    Ok(())
}

#[cfg(test)]
mod tests;
