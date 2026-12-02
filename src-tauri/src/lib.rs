#[cfg(target_os = "macos")]
mod channel;
mod cli_install;
mod default_app;
mod menu;
mod images;
mod window_frame;

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use tauri::utils::config::WindowConfig;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_sql::{Migration, MigrationKind};

#[cfg(target_os = "macos")]
use cli_install::CliInstallStatus;
use default_app::DefaultAppStatus;

/// Recently opened documents. Files are remembered by path; clipboard entries
/// keep their full text in `body`, since there is nothing to re-read them from.
/// Must match the URL the frontend passes to `Database.load`.
const DB_URL: &str = "sqlite:mdnotate.db";

fn migrations() -> Vec<Migration> {
    vec![
        // sqlx checksums each migration's SQL and refuses to open a database
        // whose applied migrations no longer match. The text below is therefore
        // frozen, indentation included — reformat it and every existing install
        // fails to open its database.
        Migration {
            version: 1,
            description: "create_recent_docs",
            sql: "CREATE TABLE recent_docs (
                  id         TEXT PRIMARY KEY,
                  kind       TEXT NOT NULL,
                  title      TEXT NOT NULL,
                  source     TEXT NOT NULL,
                  body       TEXT,
                  snippet    TEXT NOT NULL,
                  char_count INTEGER NOT NULL,
                  opened_at  INTEGER NOT NULL
              );
              CREATE INDEX idx_recent_docs_opened_at ON recent_docs (opened_at DESC);",
            kind: MigrationKind::Up,
        },
        // Highlights and comments, restored when the document is opened again.
        // `doc_hash` is the hash of the content the offsets were measured
        // against: annotations carrying any other hash were made on text that
        // has since changed, and are dropped rather than misplaced.
        // A document leaving the recents list takes its annotations with it —
        // sqlx enables `PRAGMA foreign_keys`, so the cascade really fires.
        // `start`/`end` are avoided as column names: END is an SQL keyword.
        Migration {
            version: 2,
            description: "create_annotations",
            sql: "CREATE TABLE annotations (
                      id           TEXT PRIMARY KEY,
                      doc_id       TEXT NOT NULL REFERENCES recent_docs(id) ON DELETE CASCADE,
                      doc_hash     TEXT NOT NULL,
                      quote        TEXT NOT NULL,
                      start_offset INTEGER NOT NULL,
                      end_offset   INTEGER NOT NULL,
                      comment      TEXT,
                      created_at   INTEGER NOT NULL,
                      updated_at   INTEGER NOT NULL
                  );
                  CREATE INDEX idx_annotations_doc_id ON annotations (doc_id);",
            kind: MigrationKind::Up,
        },
        // The leading half of a path — nearly always a directory — offered back
        // for completion the next time one is typed. The prefix is its own key,
        // so using one again lifts it rather than storing it twice. Nothing
        // here refers to a document: a directory outlives the documents in it,
        // and outliving the recents list is the point.
        Migration {
            version: 3,
            description: "create_path_prefixes",
            sql: "CREATE TABLE path_prefixes (
                      prefix  TEXT PRIMARY KEY,
                      used_at INTEGER NOT NULL
                  );
                  CREATE INDEX idx_path_prefixes_used_at ON path_prefixes (used_at DESC);",
            kind: MigrationKind::Up,
        },
    ]
}

/// What the router knows about every window there is.
///
/// One lock covers all of it deliberately. A document reaches a window either
/// as an event or by being left in the slot the window empties on startup, and
/// choosing between the two has to be atomic against the window announcing that
/// it has started. Split across two locks, a window that starts up in the middle
/// of that choice could have a document left in a slot it has already emptied.
struct Windows(Mutex<HashMap<String, WindowEntry>>);

#[derive(Default)]
struct WindowEntry {
    /// The document this window holds. Set as soon as one is routed here when
    /// it can be worked out from the spec — a link or a remote path cannot be,
    /// before it has been read — and corrected by the window itself once it
    /// knows what it actually opened.
    doc_id: Option<String>,
    /// Whether a document has been routed here at all. A window is spoken for
    /// from that moment, even while what it is reading has no id yet.
    taken: bool,
    /// Whether the webview has started and is listening for `open-doc`. Until
    /// it has, `pending` is the only way to reach it.
    ready: bool,
    /// A document waiting for a webview that is still starting up. The payload
    /// is whatever `doc-locator` on the frontend can read: an absolute local
    /// path, an `mdnotate://` link, or the `host:path` a link carries.
    pending: Option<String>,
}

/// Labels for the windows opened after the first. `main` is built during setup
/// and these count on from it, never reused, so one label never names two
/// windows over the life of the app.
struct NextLabel(AtomicUsize);

/// A document with as much known about it as the door it came in by could tell.
struct Incoming {
    spec: String,
    doc_id: Option<String>,
}

/// Documents that arrived before there was anywhere to put them.
///
/// An app launched by double-clicking a document is handed it before the event
/// loop reports itself ready — and our `setup` creates `main` only once it
/// does. Routed on arrival, that document
/// would find no windows at all and open one of its own, with the configured
/// window turning up empty behind it. So it waits here until there is one.
///
/// `Some` while the app is still starting: the buffer, and the fact that it is
/// still needed, are the same thing.
struct ColdStart(Mutex<Option<Vec<Incoming>>>);

/// Set while Quit is closing the windows one by one; cleared when one of them
/// refuses (see `quit` and `cancel_quit`).
struct Quitting(AtomicBool);

/// The extensions worth opening. Must stay in step with `OPENABLE_EXTENSIONS`
/// in `src/lib/doc-locator.ts`, which is the tested copy of this rule; this one
/// exists because drag-drop has to pick a file out of a drop before the
/// frontend ever sees it.
const OPENABLE_EXTENSIONS: [&str; 15] = [
    "md", "markdown", "mdown", "mkd", "txt", "text", "log", "json", "yaml", "yml", "toml", "ini",
    "conf", "csv", "tsv",
];

fn resolve_openable_path(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    if !OPENABLE_EXTENSIONS.contains(&ext.as_str()) {
        return None;
    }
    let canonical: PathBuf = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    Some(canonical.to_string_lossy().into_owned())
}

/// How the frontend will know a local file, so that one already open can be
/// recognised before it is read again. Mirrors `fileDocId` in
/// `src/lib/recent-docs.ts`; the ids of links and remote paths cannot be worked
/// out here, because that grammar lives in `doc-locator` alone.
fn file_doc_id(path: &str) -> String {
    format!("file:{path}")
}

/// Where an incoming document should go.
#[derive(Debug, PartialEq, Eq)]
enum Target {
    /// A reader link to a document already open preserves the target's state.
    Focus(String),
    /// This window: the one already showing the document — where opening it
    /// again reads it afresh, so a second double-click is a refresh — or one
    /// still on the home screen, or the one a file was dropped on.
    Deliver(String),
    /// Open this document in its own new window.
    Spawn,
}

enum OpenOrigin<'a> {
    External,
    Drop(&'a str),
    ReaderLink,
}

/// One window, as the routing rule sees it.
#[derive(Debug, PartialEq, Eq)]
struct WindowState {
    label: String,
    /// The document it holds, where that is known.
    doc_id: Option<String>,
    /// Whether it holds a document at all, identified or not.
    occupied: bool,
}

/// Pick the window a document belongs in. `windows` comes frontmost first, so
/// that "the empty one" means the one the user is looking at when more than one
/// is empty.
///
/// `Drop` identifies the window a file was dragged onto: what is dropped on a
/// window opens there, whatever it was showing. Being already open wins even
/// over that — one document, one window, is the rule the annotations depend on,
/// since two windows on one document would write to the same rows while showing
/// each other nothing.
fn choose_target(windows: &[WindowState], doc_id: Option<&str>, origin: OpenOrigin<'_>) -> Target {
    if let Some(id) = doc_id {
        if let Some(window) = windows.iter().find(|w| w.doc_id.as_deref() == Some(id)) {
            return match origin {
                OpenOrigin::ReaderLink => Target::Focus(window.label.clone()),
                _ => Target::Deliver(window.label.clone()),
            };
        }
    }
    match origin {
        OpenOrigin::ReaderLink => Target::Spawn,
        OpenOrigin::Drop(label) => Target::Deliver(label.to_string()),
        OpenOrigin::External => match windows.iter().find(|w| !w.occupied) {
            Some(window) => Target::Deliver(window.label.clone()),
            None => Target::Spawn,
        },
    }
}

/// Every window, frontmost first.
fn window_states(app: &AppHandle) -> Vec<WindowState> {
    // The windows themselves are asked who has focus before the lock is taken:
    // nothing that has to reach the event loop belongs inside it.
    let mut order: Vec<(String, bool)> = app
        .webview_windows()
        .into_iter()
        .map(|(label, window)| (label, window.is_focused().unwrap_or(false)))
        .collect();
    // `webview_windows` answers with a map, so without an order of our own the
    // window an unfocused app opens into would be whichever one hashed first.
    order.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| label_order(&b.0).cmp(&label_order(&a.0)))
    });

    let state = app.state::<Windows>();
    let windows = state.0.lock().unwrap();
    order
        .into_iter()
        .map(|(label, _)| {
            let entry = windows.get(&label);
            WindowState {
                doc_id: entry.and_then(|e| e.doc_id.clone()),
                occupied: entry.is_some_and(|e| e.taken),
                label,
            }
        })
        .collect()
}

/// The one way a document reaches a window, whichever door it came in by.
///
/// `doc_id` is how the frontend will come to know the document, where that can
/// be told from the spec alone. Without it the document cannot be recognised as
/// already open, and gets a window of its own.
fn open_spec(app: &AppHandle, spec: String, doc_id: Option<String>, origin: OpenOrigin<'_>) -> tauri::Result<()> {
    // Nothing can be routed before setup has built the initial window.
    if let Some(waiting) = app.state::<ColdStart>().0.lock().unwrap().as_mut() {
        waiting.push(Incoming { spec, doc_id });
        return Ok(());
    }
    match choose_target(&window_states(app), doc_id.as_deref(), origin) {
        Target::Focus(label) => raise(app, &label),
        Target::Deliver(label) => {
            deliver(app, &label, spec, doc_id);
            raise(app, &label);
        }
        Target::Spawn => spawn_window(app, Some(Incoming { spec, doc_id }))?,
    }
    Ok(())
}

/// The OS has no reader in which to display an open error.
fn open_external_spec(app: &AppHandle, spec: String, doc_id: Option<String>, dropped_on: Option<&str>) {
    let origin = dropped_on.map_or(OpenOrigin::External, OpenOrigin::Drop);
    if let Err(error) = open_spec(app, spec, doc_id, origin) {
        eprintln!("mdnotate: could not open a window: {error}");
    }
}

/// The frontend has already resolved the relative URL on its source host.
/// A local target also needs its filesystem identity so symlinks match Finder
/// opens. Keep the original spec for reading (its extension selects the format).
#[tauri::command]
fn open_document_link(app: AppHandle, spec: String, doc_id: String) -> Result<(), String> {
    let id = if Path::new(&spec).is_absolute() {
        let path = Path::new(&spec).canonicalize().map_err(|e| format!("Cannot open {spec}: {e}"))?;
        file_doc_id(&path.to_string_lossy())
    } else {
        doc_id
    };
    open_spec(&app, spec, Some(id), OpenOrigin::ReaderLink).map_err(|e| e.to_string())
}

/// Hand a document to a window that already exists. One whose webview is still
/// starting up cannot be listening yet, so it finds the document in its slot
/// instead — which is how a cold-start double-click arrives.
fn deliver(app: &AppHandle, label: &str, spec: String, doc_id: Option<String>) {
    let state = app.state::<Windows>();
    let mut windows = state.0.lock().unwrap();
    let entry = windows.entry(label.to_string()).or_default();
    entry.doc_id = doc_id;
    entry.taken = true;
    if !entry.ready {
        entry.pending = Some(spec);
        return;
    }
    drop(windows);
    let _ = app.emit_to(label, "open-doc", spec);
}

/// How a window about to be opened appears in the registry.
///
/// A window opened on nothing — which is what ⌘N asks for — must **not** be
/// marked `taken`. It is precisely the "still on the home screen" window of
/// `choose_target`'s second rule: the next document double-clicked in Finder
/// belongs in it, not in a third window opened beside it.
fn spawn_entry(doc: Option<Incoming>) -> WindowEntry {
    match doc {
        Some(Incoming { spec, doc_id }) => WindowEntry {
            doc_id,
            taken: true,
            ready: false,
            pending: Some(spec),
        },
        None => WindowEntry::default(),
    }
}

/// Open another window, on a document or on the home screen.
fn spawn_window(app: &AppHandle, doc: Option<Incoming>) -> tauri::Result<()> {
    let label = format!(
        "doc-{}",
        app.state::<NextLabel>().0.fetch_add(1, Ordering::Relaxed)
    );
    // The entry has to exist before the window does: the webview starts up on
    // its own schedule and asks for its document the moment it can.
    app.state::<Windows>()
        .0
        .lock()
        .unwrap()
        .insert(label.clone(), spawn_entry(doc));

    let built = build_window(app, &label);
    if built.is_err() {
        app.state::<Windows>().0.lock().unwrap().remove(&label);
    }
    built.map(|_| ())
}

/// The only construction path, including main (config has `create: false`).
/// Keep configured chrome and constraints while restoring the user's frame.
fn build_window(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let mut config = window_config(app);
    config.label = label.to_string();
    let mut builder = WebviewWindowBuilder::from_config(app, &config)?;
    if let Some(frame) = window_frame::initial_frame(app) {
        builder = builder.position(frame.x, frame.y).inner_size(frame.width, frame.height);
    }
    let window = builder.build()?;
    window_frame::register(&window)?;
    Ok(window)
}

fn window_config(app: &AppHandle) -> WindowConfig {
    app.config()
        .app
        .windows
        .first()
        .cloned()
        .unwrap_or_default()
}

/// How recently a window was opened, read off its label: `main` came first and
/// the `doc-N` labels count on from there. It stands in for the front-to-back
/// order while the app is in the background and nothing is focused at all —
/// which is precisely when a document arrives from somewhere else.
fn label_order(label: &str) -> usize {
    label
        .strip_prefix("doc-")
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
}

/// The window the user is looking at: the focused one, or failing that the one
/// opened most recently — never an arbitrary one, or a new window would be laid
/// on top of a window it was not stepped off.
fn front_window(app: &AppHandle) -> Option<WebviewWindow> {
    let mut windows: Vec<(String, WebviewWindow)> = app.webview_windows().into_iter().collect();
    windows.sort_by_key(|(label, _)| std::cmp::Reverse(label_order(label)));
    windows
        .iter()
        .find(|(_, window)| window.is_focused().unwrap_or(false))
        .or_else(|| windows.first())
        .map(|(_, window)| window.clone())
}

fn raise(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// File ▸ New Window: a window sitting on the home screen. Cascaded, labelled
/// and permitted exactly as a window opened on a document is — the only
/// difference is that it holds nothing, and so is where the next document
/// arriving from outside will land.
///
/// Building a window has to happen on the main thread on macOS, and a menu
/// event is not promised to be delivered on one.
fn new_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = spawn_window(&handle, None) {
            eprintln!("mdnotate: could not open a window: {e}");
        }
    });
}

/// File ▸ Open…: not a system file dialog, but a note to the frontend to show
/// its own panel — the paths this app is opened by are mostly pasted or built
/// from a remembered directory, and a file dialog can reach neither those nor
/// another machine. The system dialog is still there, one click into the panel.
///
/// `emit_to` rather than `emit`, for the reason `deliver` uses it: a broadcast
/// would put a panel up in every window at once.
fn open_dialog(app: &AppHandle) {
    match front_window(app) {
        Some(window) => {
            let _ = app.emit_to(window.label(), "open-dialog", ());
        }
        // No windows left to ask — on macOS the app outlives the last one. A
        // new window is all that is wanted here: its home screen *is* the panel.
        None => new_window(app),
    }
}

/// mdnotate ▸ Quit (⌘Q): close the windows, each the way its own close button
/// would, rather than terminating on the spot. A window with unsaved edits
/// asks Save / Don't Save / Cancel before it goes (its frontend intercepts the
/// close request); a clean one simply closes.
///
/// One at a time, front window first: the next is only asked once the last is
/// gone (`Destroyed` calls `close_next_for_quit`). Closing them all at once
/// would put up every window's question together, and a Cancel in one could
/// not take back the Don't Save already given in another. A Cancel ends the
/// quit with that window still open; the ones already closed stay closed.
///
/// The system's own Quit cannot do this: tao never answers
/// `applicationShouldTerminate:`, so `terminate:` goes straight to exiting and
/// `ExitRequested` is not consulted. See `menu.rs`.
fn quit(app: &AppHandle) {
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    close_next_for_quit(app, None);
}

/// The next step of a quit: close the front window other than `gone` (which is
/// being destroyed and may still be listed), or exit when none is left.
fn close_next_for_quit(app: &AppHandle, gone: Option<&str>) {
    let mut windows: Vec<(String, WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| Some(label.as_str()) != gone)
        .collect();
    windows.sort_by_key(|(label, _)| std::cmp::Reverse(label_order(label)));
    let next = windows
        .iter()
        .find(|(_, window)| window.is_focused().unwrap_or(false))
        .or_else(|| windows.first());
    match next {
        Some((_, window)) => {
            let _ = window.close();
        }
        None => app.exit(0),
    }
}

/// A window turning a close request down — the user chose Cancel over unsaved
/// edits. Whatever quit was under way stops there. Sent on every refusal, quit
/// or not: outside a quit it changes nothing.
#[tauri::command]
fn cancel_quit(state: tauri::State<'_, Quitting>) {
    state.0.store(false, Ordering::SeqCst);
}

fn open_path(app: &AppHandle, path: &Path, dropped_on: Option<&str>) {
    if let Some(resolved) = resolve_openable_path(path) {
        let doc_id = file_doc_id(&resolved);
        open_external_spec(app, resolved, Some(doc_id), dropped_on);
    }
}

/// A command-line argument or a forwarded argv: either a link, or a path to
/// resolve against the working directory it was typed in.
fn open_argument(app: &AppHandle, arg: &str, cwd: &Path) {
    // A scheme is case-insensitive, and a link typed by hand may not be lowercase.
    if arg.len() >= 11 && arg[..11].eq_ignore_ascii_case("mdnotate://") {
        open_external_spec(app, arg.to_string(), None, None);
        return;
    }
    let path = Path::new(arg);
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    };
    open_path(app, &abs, None);
}

/// A local file's text together with where it really lives.
#[derive(serde::Serialize)]
struct LocalFile {
    path: String,
    content: String,
    /// Last written, in milliseconds since the epoch. `None` where the platform
    /// or the filesystem does not record one — the reader simply says less.
    modified: Option<u64>,
}

/// When a file was last written, as the front end counts time.
fn modified_millis(path: &Path) -> Option<u64> {
    let time = std::fs::metadata(path).ok()?.modified().ok()?;
    let since_epoch = time.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(since_epoch.as_millis() as u64)
}

/// Read a local file, answering with its canonical path as well as its text.
///
/// Identity follows the resolved path so that one document is one recents entry
/// however it was named: `/tmp/a.md` and `/private/tmp/a.md` are the same file,
/// and only the paths the OS hands us arrive canonical already.
///
/// The modification time is read here rather than when it comes to be shown, so
/// that what the reader is told is the age of the text in front of them and not
/// of some later edit they have yet to see.
#[tauri::command]
fn read_local_file(path: String) -> Result<LocalFile, String> {
    let content = std::fs::read_to_string(&path).map_err(|e| format!("Failed to read {path}: {e}"))?;
    let canonical = Path::new(&path)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(&path));
    let modified = modified_millis(&canonical);
    Ok(LocalFile {
        path: canonical.to_string_lossy().into_owned(),
        content,
        modified,
    })
}

/// How a save went. A conflict is an answer rather than an error: the file has
/// been written by something else since we last knew it, nothing was written,
/// and whether to write anyway is the user's call.
#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WriteOutcome {
    Saved { modified: Option<u64> },
    Conflict,
}

/// Whether the file has been written since `expected`. Only a recorded time
/// that differs counts: with no time to compare — a filesystem that keeps
/// none, or a file that has since gone — writing simply puts it (back) there.
fn write_conflicts(expected: Option<u64>, current: Option<u64>) -> bool {
    matches!((expected, current), (Some(expected), Some(current)) if expected != current)
}

/// Save a document back to its local file.
///
/// In place rather than through a temporary file and a rename: a rename gives
/// the file a new inode, which breaks hard links, drops whatever extended
/// attributes the old one carried, and makes editors and watchers holding the
/// file see it deleted. A local write of a text file is quick enough not to
/// need the protection a rename buys.
///
/// `expected_modified` is the modification time the frontend last read or
/// wrote; `None` writes regardless, which is how an overwrite the user agreed
/// to is asked for.
#[tauri::command]
fn write_local_file(path: String, content: String, expected_modified: Option<u64>) -> Result<WriteOutcome, String> {
    let file = Path::new(&path);
    if write_conflicts(expected_modified, modified_millis(file)) {
        return Ok(WriteOutcome::Conflict);
    }
    std::fs::write(file, content).map_err(|e| format!("Failed to write {path}: {e}"))?;
    Ok(WriteOutcome::Saved {
        modified: modified_millis(file),
    })
}

/// A window collecting the document it was opened for, if it was opened for
/// one. Asking is also how a window says it is listening: everything routed
/// after this call arrives as an event instead of being left in the slot.
#[tauri::command]
fn take_pending_doc(window: tauri::Window, state: tauri::State<'_, Windows>) -> Option<String> {
    let mut windows = state.0.lock().unwrap();
    let entry = windows.entry(window.label().to_string()).or_default();
    entry.ready = true;
    entry.pending.take()
}

/// A window saying which document it now holds, or `None` when an attempt to
/// open one came to nothing. Routing the next document depends on it: a window
/// already showing that document is raised instead of opening a second copy,
/// and a window still on the home screen is filled rather than pushed aside.
#[tauri::command]
fn set_window_doc(window: tauri::Window, doc_id: Option<String>, state: tauri::State<'_, Windows>) {
    let mut windows = state.0.lock().unwrap();
    let entry = windows.entry(window.label().to_string()).or_default();
    entry.taken = doc_id.is_some();
    entry.doc_id = doc_id;
}

/// Absolute, because an app launched from Finder gets a bare `PATH`.
const SSH_BINARY: &str = "/usr/bin/ssh";
/// Long enough for a sleeping host to answer, short enough not to look hung.
const SSH_CONNECT_TIMEOUT: &str = "10";
const MAX_REMOTE_BYTES: u64 = 8 * 1024 * 1024;

/// Wrap a path for the remote shell. ssh joins its trailing arguments with
/// spaces and hands the result to a shell we do not control, so the path has to
/// arrive already quoted or every space in it becomes an argument break.
pub(crate) fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The most useful line of ssh's complaint, which is the last one it wrote.
pub(crate) fn last_line(stderr: &str) -> String {
    stderr
        .lines()
        .filter(|l| !l.trim().is_empty())
        .next_back()
        .unwrap_or("no output")
        .trim()
        .to_string()
}

/// Read a file from another machine over ssh.
///
/// Shelling out rather than speaking the protocol ourselves is the whole point:
/// it inherits `~/.ssh/config` entire — aliases, `Include`, `ProxyJump`, and an
/// existing `ControlMaster` socket, which turns this into a local-speed read
/// needing no authentication at all.
///
/// `BatchMode` keeps it from stopping on a prompt no one can see. It must run
/// off the main thread: a sync command would block the window for as long as
/// the connection takes.
#[tauri::command(async)]
fn read_remote_file(host: String, path: String) -> Result<String, String> {
    let mut child = Command::new(SSH_BINARY)
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg(format!("ConnectTimeout={SSH_CONNECT_TIMEOUT}"))
        .arg("--")
        .arg(&host)
        .arg("cat")
        .arg("--")
        .arg(shell_quote(&path))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run ssh: {e}"))?;

    // Read to a cap rather than to the end. Stopping short without killing the
    // child would leave `cat` blocked on a full pipe and the wait below hanging.
    let mut out = Vec::new();
    let mut stdout = child.stdout.take().expect("stdout was piped");
    let read = stdout.by_ref().take(MAX_REMOTE_BYTES + 1).read_to_end(&mut out);
    let too_large = out.len() as u64 > MAX_REMOTE_BYTES;
    if read.is_err() || too_large {
        let _ = child.kill();
        let _ = child.wait();
        return Err(match read {
            Err(e) => format!("Could not read {host}:{path} — {e}"),
            Ok(_) => format!(
                "{host}:{path} is larger than {} MB",
                MAX_REMOTE_BYTES / 1024 / 1024
            ),
        });
    }

    let status = child.wait().map_err(|e| format!("ssh failed: {e}"))?;
    let mut stderr = String::new();
    if let Some(mut pipe) = child.stderr.take() {
        let _ = pipe.read_to_string(&mut stderr);
    }

    if !status.success() {
        // 255 is ssh's own "could not connect"; anything else came back from
        // the remote `cat`, which already says what went wrong.
        return Err(if status.code() == Some(255) {
            format!(
                "Could not reach {host}: {}. If it needs a key, run `ssh {host}` in a terminal once.",
                last_line(&stderr)
            )
        } else {
            format!("Could not read {host}:{path} — {}", last_line(&stderr))
        });
    }

    String::from_utf8(out).map_err(|_| format!("{host}:{path} is not text"))
}

#[tauri::command]
fn markdown_default_app_status(app: AppHandle) -> DefaultAppStatus {
    default_app::status(&app.config().identifier)
}

#[tauri::command]
fn set_markdown_default_app(app: AppHandle) {
    default_app::request_default(&app.config().identifier);
}

/// Where the app's own bundled CLI command is, and every directory worth looking
/// in for a link to it. `custom_dir` is a directory the user typed in some
/// earlier session and the frontend has remembered for us: this side keeps no
/// state, so without being told again it would report a command installed
/// somewhere unusual as missing.
#[cfg(target_os = "macos")]
fn cli_dirs(app: &AppHandle, custom_dir: Option<String>) -> (Vec<PathBuf>, PathBuf) {
    let home = app.path().home_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let command = app
        .path()
        .resource_dir()
        .map(|dir| cli_install::command_path(&dir))
        .unwrap_or_default();
    let mut dirs = cli_install::well_known_dirs(&home);
    // Appended rather than replacing anything, and only when it is somewhere
    // new: a custom directory that happens to be one of the two well-known ones
    // would otherwise be reported on twice.
    if let Some(dir) = custom_dir {
        let dir = PathBuf::from(dir);
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    (dirs, command)
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn cli_install_status(app: AppHandle, custom_dir: Option<String>) -> CliInstallStatus {
    let (dirs, command) = cli_dirs(&app, custom_dir);
    cli_install::status(&dirs, &command)
}

/// Put the `mdnotate` command in `dir`. Must be async: a directory we cannot
/// write to sends this through macOS's administrator prompt, and that prompt
/// stays up until the user answers it — on the main thread, that is the whole
/// window frozen behind it.
#[cfg(target_os = "macos")]
#[tauri::command(async)]
fn cli_install(app: AppHandle, dir: String) -> Result<(), String> {
    let (_, command) = cli_dirs(&app, None);
    cli_install::install(Path::new(&dir), &command)
}

#[cfg(target_os = "macos")]
#[tauri::command(async)]
fn cli_uninstall(app: AppHandle, dir: String) -> Result<(), String> {
    let (_, command) = cli_dirs(&app, None);
    cli_install::uninstall(Path::new(&dir), &command)
}

// Window dragging for the toolbar. tauri's stock `start_dragging` reaches
// tao's drag_window through an async command plus an event-loop user message,
// by which point NSApp.currentEvent is a LeftMouseDragged — and macOS 26
// (Tahoe) makes performWindowDragWithEvent: a silent no-op for anything but a
// live LeftMouseDown (earlier releases tolerated the stale event, which is why
// drag regions used to work). This command must stay synchronous: sync
// commands run on the main thread while the mousedown is still being
// dispatched, so a LeftMouseDown synthesized here at the live cursor position
// is accepted. The frontend hook lives in `src/lib/window-drag.ts`.
#[cfg(target_os = "macos")]
#[tauri::command]
fn start_window_drag(window: tauri::Window) -> Result<(), String> {
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }

    let ns_win = window.ns_window().map_err(|e| e.to_string())? as *mut AnyObject;
    unsafe {
        let screen_loc: CGPoint = msg_send![class!(NSEvent), mouseLocation];
        let local_loc: CGPoint = msg_send![ns_win, convertPointFromScreen: screen_loc];
        let win_number: isize = msg_send![ns_win, windowNumber];
        let proc_info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
        let uptime: f64 = msg_send![proc_info, systemUptime];

        let event: *mut AnyObject = msg_send![
            class!(NSEvent),
            mouseEventWithType: 1usize, // NSEventTypeLeftMouseDown
            location: local_loc,
            modifierFlags: 0usize,
            timestamp: uptime,
            windowNumber: win_number,
            context: std::ptr::null_mut::<AnyObject>(),
            eventNumber: 0isize,
            clickCount: 1isize,
            pressure: 1.0f32,
        ];
        if event.is_null() {
            return Err("failed to synthesize drag event".into());
        }
        let _: () = msg_send![ns_win, performWindowDragWithEvent: event];
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        choose_target, modified_millis, spawn_entry, write_conflicts, write_local_file, Incoming, Target, WindowState,
        OpenOrigin, WriteOutcome,
    };

    /// A save is refused only when the file carries a modification time and it
    /// is not the one the frontend last saw.
    #[test]
    fn a_write_conflicts_only_when_the_file_was_written_since() {
        assert!(!write_conflicts(Some(100), Some(100)));
        assert!(write_conflicts(Some(100), Some(200)));
        // Asked to write regardless: an overwrite the user agreed to.
        assert!(!write_conflicts(None, Some(200)));
        // Nothing on disk to compare with — gone, or never timed: write it back.
        assert!(!write_conflicts(Some(100), None));
    }

    /// The unit is the thing worth pinning down: seconds where milliseconds were
    /// meant would read back as a date in 1970 without failing anywhere.
    #[test]
    fn modification_time_is_in_milliseconds_since_the_epoch() {
        let path = std::env::temp_dir().join("mdnotate-modified-millis-test.md");
        std::fs::write(&path, "hello").expect("could not write the test file");

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let modified = modified_millis(&path).expect("a file just written has a modification time");

        assert!(
            modified.abs_diff(now) < 60_000,
            "a file written a moment ago reported {modified}, against a clock reading {now}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_file_that_is_not_there_has_no_modification_time() {
        assert_eq!(
            modified_millis(std::path::Path::new("/nonexistent/mdnotate/never.md")),
            None
        );
    }

    /// A file of its own for each test and each run, so tests running in
    /// parallel never write over one another's.
    fn scratch_file(name: &str, content: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("mdnotate-write-test-{}-{name}", std::process::id()));
        std::fs::write(&path, content).expect("could not write the scratch file");
        path
    }

    fn write(path: &std::path::Path, content: &str, expected: Option<u64>) -> WriteOutcome {
        write_local_file(path.to_string_lossy().into_owned(), content.to_string(), expected)
            .expect("the write itself should not fail")
    }

    /// The modification time handed back is the one the next save compares
    /// against, so it has to be the file's own — or the very next ⌘S would
    /// call its own write a conflict.
    #[test]
    fn a_save_writes_the_text_and_answers_with_the_files_new_time() {
        let path = scratch_file("save.md", "before\n");
        let opened_at = modified_millis(&path);

        match write(&path, "after\r\n", opened_at) {
            WriteOutcome::Saved { modified } => assert_eq!(modified, modified_millis(&path)),
            WriteOutcome::Conflict => panic!("an unchanged file was reported as changed"),
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "after\r\n");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_file_written_since_it_was_read_is_left_alone() {
        let path = scratch_file("conflict.md", "theirs\n");
        let on_disk = modified_millis(&path).expect("a file just written has a modification time");

        assert!(matches!(write(&path, "ours\n", Some(on_disk - 1_000)), WriteOutcome::Conflict));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "theirs\n");
        let _ = std::fs::remove_file(&path);
    }

    /// No expected time is how "Overwrite" is asked for.
    #[test]
    fn a_write_without_an_expected_time_goes_ahead_regardless() {
        let path = scratch_file("overwrite.md", "theirs\n");

        assert!(matches!(write(&path, "ours\n", None), WriteOutcome::Saved { .. }));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "ours\n");
        let _ = std::fs::remove_file(&path);
    }

    fn window(label: &str, doc_id: Option<&str>) -> WindowState {
        WindowState {
            label: label.to_string(),
            doc_id: doc_id.map(str::to_string),
            occupied: doc_id.is_some(),
        }
    }

    #[test]
    fn reader_links_spawn_even_with_an_empty_window_and_only_focus_an_existing_target() {
        let windows = [window("main", Some("file:/source.md")), window("doc-1", None)];
        assert_eq!(choose_target(&windows, Some("file:/next.md"), OpenOrigin::ReaderLink), Target::Spawn);
        assert_eq!(
            choose_target(&windows, Some("file:/source.md"), OpenOrigin::ReaderLink),
            Target::Focus("main".into())
        );
        let windows = [window("doc-2", Some("ssh:host:next.md"))];
        assert_eq!(
            choose_target(&windows, Some("ssh:host:next.md"), OpenOrigin::ReaderLink),
            Target::Focus("doc-2".into())
        );
    }

    /// A window still on the home screen, which is what a cold start leaves
    /// behind: filling it is what keeps a double-clicked file from arriving
    /// next to an empty window rather than in it.
    #[test]
    fn an_empty_window_takes_the_document() {
        let windows = [window("main", None)];
        assert_eq!(
            choose_target(&windows, Some("file:/a.md"), OpenOrigin::External),
            Target::Deliver("main".into())
        );
    }

    #[test]
    fn the_frontmost_empty_window_takes_it() {
        let windows = [window("doc-2", None), window("main", None)];
        assert_eq!(
            choose_target(&windows, Some("file:/a.md"), OpenOrigin::External),
            Target::Deliver("doc-2".into())
        );
    }

    /// Opening it again is how a document is refreshed, so it goes back to the
    /// window that has it rather than to a second one.
    #[test]
    fn a_document_already_open_goes_back_to_its_own_window() {
        let windows = [window("main", Some("file:/a.md")), window("doc-1", Some("file:/b.md"))];
        assert_eq!(
            choose_target(&windows, Some("file:/b.md"), OpenOrigin::External),
            Target::Deliver("doc-1".into())
        );
    }

    #[test]
    fn a_window_reading_something_else_is_left_alone() {
        let windows = [window("main", Some("file:/a.md"))];
        assert_eq!(choose_target(&windows, Some("file:/b.md"), OpenOrigin::External), Target::Spawn);
    }

    #[test]
    fn no_windows_at_all_means_a_new_one() {
        assert_eq!(choose_target(&[], Some("file:/a.md"), OpenOrigin::External), Target::Spawn);
    }

    /// A link and a remote path have no id until they have been read, so they
    /// cannot be recognised as already open — but they must still not land on
    /// top of someone's document.
    #[test]
    fn an_unrecognisable_document_still_gets_its_own_window() {
        let windows = [window("main", Some("file:/a.md"))];
        assert_eq!(choose_target(&windows, None, OpenOrigin::External), Target::Spawn);
    }

    #[test]
    fn an_unrecognisable_document_takes_an_empty_window() {
        let windows = [window("main", None)];
        assert_eq!(choose_target(&windows, None, OpenOrigin::External), Target::Deliver("main".into()));
    }

    /// Until its window has read it, a document on its way has no id — but the
    /// window is spoken for all the same, or the next one would land on it.
    #[test]
    fn a_window_with_a_document_on_the_way_is_not_empty() {
        let windows = [WindowState {
            label: "doc-1".into(),
            doc_id: None,
            occupied: true,
        }];
        assert_eq!(choose_target(&windows, Some("file:/a.md"), OpenOrigin::External), Target::Spawn);
    }

    #[test]
    fn a_drop_opens_in_the_window_it_landed_on() {
        let windows = [window("main", Some("file:/a.md")), window("doc-1", None)];
        assert_eq!(
            choose_target(&windows, Some("file:/b.md"), OpenOrigin::Drop("main")),
            Target::Deliver("main".into())
        );
    }

    /// Being already open wins over everything, the window it was dropped on
    /// included: two windows on one document would write annotations to the
    /// same rows while showing each other nothing.
    #[test]
    fn a_drop_goes_to_the_window_that_already_has_it() {
        let windows = [window("main", None), window("doc-1", Some("file:/b.md"))];
        assert_eq!(
            choose_target(&windows, Some("file:/b.md"), OpenOrigin::Drop("main")),
            Target::Deliver("doc-1".into())
        );
    }

    /// The other half of `an_empty_window_is_not_spoken_for`, stated from the
    /// routing side: a window opened by ⌘N is where the next double-clicked
    /// document goes, rather than a reason to open a third one.
    #[test]
    fn a_window_opened_from_the_menu_is_where_the_next_document_goes() {
        let windows = [window("doc-1", None), window("main", Some("file:/a.md"))];
        assert_eq!(
            choose_target(&windows, Some("file:/b.md"), OpenOrigin::External),
            Target::Deliver("doc-1".into())
        );
    }

    /// The one thing in all of this that can go wrong without saying anything.
    /// Marked `taken`, a window opened by ⌘N stops being "the empty one", and
    /// the next document double-clicked in Finder quietly opens a window of its
    /// own beside it — no error, nothing in the log, just one window too many.
    #[test]
    fn an_empty_window_is_not_spoken_for() {
        let entry = spawn_entry(None);
        assert!(!entry.taken);
        assert!(entry.pending.is_none());
        assert!(entry.doc_id.is_none());
    }

    #[test]
    fn a_window_opened_on_a_document_carries_it() {
        let entry = spawn_entry(Some(Incoming {
            spec: "/a.md".into(),
            doc_id: Some("file:/a.md".into()),
        }));
        assert!(entry.taken);
        assert_eq!(entry.pending.as_deref(), Some("/a.md"));
        assert_eq!(entry.doc_id.as_deref(), Some("file:/a.md"));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A dev build gets its own identifier, and with it its own data directory
    // and single-instance socket, before anything reads the config.
    let mut context = tauri::generate_context!();
    let identifier = channel::identifier(&context.config().identifier, channel::current());
    context.config_mut().identifier = identifier;

    let app = tauri::Builder::default()
        .menu(menu::build_menu)
        .on_menu_event(|app, event| match menu::menu_action(event.id().0.as_str()) {
            Some(menu::MenuAction::NewWindow) => new_window(app),
            Some(menu::MenuAction::OpenFile) => open_dialog(app),
            Some(menu::MenuAction::Quit) => quit(app),
            // Every predefined item — quit, close, copy — arrives here too.
            None => {}
        })
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if argv.len() > 1 {
                // argv comes from the second instance; resolve relative paths
                // against its working directory, not ours.
                open_argument(app, &argv[1], Path::new(&cwd));
            } else if let Some(window) = front_window(app) {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations(DB_URL, migrations())
                .build(),
        )
        .manage(Windows(Mutex::new(HashMap::new())))
        .manage(NextLabel(AtomicUsize::new(1)))
        .manage(ColdStart(Mutex::new(Some(Vec::new()))))
        .manage(Quitting(AtomicBool::new(false)))
        .manage(window_frame::WindowFrames::default())
        .invoke_handler(tauri::generate_handler![
            images::resolve_doc_images,
            images::read_doc_image,
            read_local_file,
            open_document_link,
            read_remote_file,
            write_local_file,
            cancel_quit,
            take_pending_doc,
            set_window_doc,
            markdown_default_app_status,
            set_markdown_default_app,
            cli_install_status,
            cli_install,
            cli_uninstall,
            start_window_drag
        ])
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                window_frame::remember(window);
            }
            // Dropped on a window is opened in that window, whatever it was
            // showing — unless it turns out to be open elsewhere already.
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                for path in paths {
                    if resolve_openable_path(path).is_some() {
                        open_path(window.app_handle(), path, Some(window.label()));
                        break;
                    }
                }
            }
            // Nothing is left of a closed window but its entry, which would
            // otherwise go on claiming a document nobody is reading.
            tauri::WindowEvent::Destroyed => {
                window_frame::forget(window);
                window.state::<Windows>().0.lock().unwrap().remove(window.label());
                // A quit in progress moves on to the next window.
                if window.state::<Quitting>().0.load(Ordering::SeqCst) {
                    close_next_for_quit(window.app_handle(), Some(window.label()));
                }
            }
            _ => {}
        })
        .setup(|app| {
            build_window(app.handle(), "main")?;
            #[cfg(not(target_os = "macos"))]
            {
                let args: Vec<String> = std::env::args().collect();
                if args.len() > 1 {
                    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                    open_argument(app.handle(), &args[1], &cwd);
                }
            }
            // Main now exists with its restored frame. Whatever arrived before
            // Ready can finally be routed into it instead of a second window.
            let waiting = app.state::<ColdStart>().0.lock().unwrap().take();
            for doc in waiting.unwrap_or_default() {
                open_external_spec(app.handle(), doc.spec, doc.doc_id, None);
            }
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        // macOS delivers both a double-clicked file and a clicked mdnotate://
        // link through the same `application:openURLs:`. Anything that is not a
        // file goes to the frontend as it stands: the link grammar lives in
        // `doc-locator`, where it is tested, rather than being parsed twice.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &_event {
            for url in urls {
                match url.to_file_path() {
                    Ok(path) => open_path(_app_handle, &path, None),
                    Err(_) => open_external_spec(_app_handle, url.as_str().to_string(), None, None),
                }
            }
        }
    });
}
