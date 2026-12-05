/*
 * Exports:
 * - DesktopAppController: own the hidden Node app child, its bounded crash restarts, readiness, browser opening, logging,
 *   panic logging, and Quit lifecycle.
 */
use workbench_native::{rotating_log_writer::RotatingLogWriter, windows_child_job::WindowsChildJob};
use serde::Deserialize;
use std::{
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

const RECORD_PREFIX: &str = "\u{001e}WORKBENCH_DESKTOP_V1 ";
const QUIT_DEADLINE: Duration = Duration::from_secs(10);
const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(100);

fn quit_deadline_expired(deadline: Option<Instant>, now: Instant) -> bool {
    deadline.is_some_and(|deadline| now >= deadline)
}

fn unexpected_child_failure(
    succeeded: bool,
    shutdown_intent: Option<ShutdownIntent>,
    diagnostic: Option<&str>,
) -> Option<String> {
    if succeeded || shutdown_intent.is_some() {
        return None;
    }
    Some(match diagnostic {
        Some(diagnostic) => format!("Workbench app exited unexpectedly.\n\n{diagnostic}"),
        None => "Workbench app exited unexpectedly. See .workbench/logs for details.".into(),
    })
}

enum ManagerCommand {
    Quit,
    Restart,
}

/// Crash-loop bound: more unexpected exits than this within the window fall back to the failure dialog.
const RESTART_LIMIT: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(60);

#[derive(Default)]
struct RestartHistory {
    recent: Vec<Instant>,
}

impl RestartHistory {
    /// Whether another unexpected exit may restart the app now, recording the restart when it may.
    fn admit(&mut self, now: Instant) -> bool {
        self.recent
            .retain(|restarted| now.saturating_duration_since(*restarted) < RESTART_WINDOW);
        if self.recent.len() >= RESTART_LIMIT {
            return false;
        }
        self.recent.push(now);
        true
    }
}

struct RunningChild {
    child: Child,
    job: WindowsChildJob,
    stdin: ChildStdin,
    stdout_thread: thread::JoinHandle<()>,
    stderr_thread: thread::JoinHandle<()>,
    last_child_diagnostic: Arc<Mutex<Option<String>>>,
}

enum ChildEnd {
    Exited {
        status: ExitStatus,
        intent: Option<ShutdownIntent>,
        diagnostic: Option<String>,
    },
    /// The manager killed the process tree; a Restart intent still replaces the tray.
    Terminated(Option<ShutdownIntent>),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum ShutdownIntent {
    Quit,
    Restart,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum AppOriginChange {
    Moved,
    Ready,
    Unchanged,
}

/// The app's loopback origin from readiness, plus the address it announces for its chosen connection mode.
#[derive(Default)]
struct AppOriginState {
    launch: Option<String>,
    open_when_ready: bool,
    origin: Option<String>,
}

impl AppOriginState {
    /// The address to copy: the announced one, or the always-working loopback launcher until it arrives.
    fn launch_url(&self) -> Option<String> {
        self.launch.clone().or_else(|| {
            self.origin
                .as_ref()
                .map(|origin| format!("{origin}/launch"))
        })
    }

    /// Opening waits for the announced address so it never lands on the wrong one.
    fn request_open(&mut self) -> Option<String> {
        match self.launch.clone() {
            Some(url) => Some(url),
            None => {
                self.open_when_ready = true;
                None
            }
        }
    }

    fn take_open(&mut self) -> bool {
        let open = self.open_when_ready && self.launch.is_some();
        if open {
            self.open_when_ready = false;
        }
        open
    }

    fn update(&mut self, next: String, requested: bool) -> (AppOriginChange, bool) {
        if self.origin.as_ref() == Some(&next) {
            return (AppOriginChange::Unchanged, false);
        }
        let change = if self.origin.is_some() {
            AppOriginChange::Moved
        } else {
            AppOriginChange::Ready
        };
        self.origin = Some(next);
        if change == AppOriginChange::Ready && requested {
            self.open_when_ready = true;
        }
        (change, change == AppOriginChange::Ready && self.take_open())
    }

    /// Returns whether a held open request should now fire.
    fn set_launch(&mut self, url: String) -> bool {
        self.launch = Some(url);
        self.take_open()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
enum DesktopRecord {
    AlreadyRunning { version: u8 },
    Ready {
        #[serde(rename = "appOrigin")]
        app_origin: String,
        #[serde(rename = "openBrowser")]
        open_browser: bool,
        version: u8,
    },
    LaunchUrl { url: String, version: u8 },
    Restart { version: u8 },
    Quit { version: u8 },
}

pub struct DesktopAppController {
    app_origin: Mutex<AppOriginState>,
    command_sender: Sender<ManagerCommand>,
    command_receiver: Mutex<Option<Receiver<ManagerCommand>>>,
    exit_allowed: AtomicBool,
    headless: AtomicBool,
    log: Arc<Mutex<RotatingLogWriter>>,
    repository_root_path: PathBuf,
    shutdown_started: AtomicBool,
    started: AtomicBool,
}

impl DesktopAppController {
    pub fn new(repository_root_path: PathBuf) -> Result<Self, String> {
        let log = RotatingLogWriter::new(
            repository_root_path.join(".workbench").join("logs"),
            "workbench-app",
            1_000,
            5,
        )
        .map_err(|error| format!("Unable to create Workbench app log: {error}"))?;
        let (command_sender, command_receiver) = mpsc::channel();
        Ok(Self {
            app_origin: Mutex::new(AppOriginState::default()),
            command_sender,
            command_receiver: Mutex::new(Some(command_receiver)),
            exit_allowed: AtomicBool::new(false),
            headless: AtomicBool::new(false),
            log: Arc::new(Mutex::new(log)),
            repository_root_path,
            shutdown_started: AtomicBool::new(false),
            started: AtomicBool::new(false),
        })
    }

    pub fn exit_allowed(&self) -> bool {
        self.exit_allowed.load(Ordering::SeqCst)
    }

    /// Mark that no system-tray backend is available, so readiness opens the browser
    /// itself instead of the tray's "Open url" menu.
    pub fn note_system_tray_unavailable(&self) {
        self.headless.store(true, Ordering::SeqCst);
        self.log_launcher(
            "System tray backend is unavailable (libayatana-appindicator3 or libappindicator3). Running without a tray icon; the Workbench URL opens in the browser when the app is ready.",
        );
    }

    pub fn open_browser(&self, app: &AppHandle) {
        let url = self
            .app_origin
            .lock()
            .expect("app origin lock poisoned")
            .request_open();
        let Some(url) = url else {
            self.log_launcher("Workbench app URL is not ready; retaining the open request.");
            return;
        };
        if let Err(error) = app.opener().open_url(url, None::<&str>) {
            self.log_launcher(&format!("Unable to open Workbench browser: {error}"));
        }
    }

    pub fn copy_url(&self) {
        let Some(url) = self.launch_url() else {
            self.log_launcher("Workbench app URL is not ready to copy.");
            return;
        };
        let result = arboard::Clipboard::new()
            .and_then(|mut clipboard| clipboard.set_text(url));
        if let Err(error) = result {
            self.log_launcher(&format!("Unable to copy Workbench URL: {error}"));
        }
    }

    pub fn request_quit(&self) {
        self.request_shutdown(
            ManagerCommand::Quit,
            "Unable to deliver Quit to the Workbench app process manager.",
        );
    }

    fn request_restart(&self) {
        self.request_shutdown(
            ManagerCommand::Restart,
            "Unable to deliver Restart to the Workbench app process manager.",
        );
    }

    fn request_shutdown(&self, command: ManagerCommand, failure: &str) {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return;
        }
        if self.command_sender.send(command).is_err() {
            self.log_launcher(failure);
        }
    }

    /// Record tray panics in the app log; the tray has no console and its launcher's pipes close after startup.
    pub fn log_panics(&self) {
        let log = Arc::clone(&self.log);
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            // A panic while writing the log already holds its lock; never wait on it.
            if let Ok(mut log) = log.try_lock() {
                let _ = log.write_launcher_line(&format!("Workbench tray panicked: {info}"));
            }
            previous(info);
        }));
    }

    pub fn start(self: &Arc<Self>, app: AppHandle) -> Result<(), String> {
        if self.started.swap(true, Ordering::SeqCst) {
            return Err("Workbench desktop app controller has already started.".into());
        }
        let receiver = self
            .command_receiver
            .lock()
            .map_err(|_| "Workbench app command receiver lock failed.")?
            .take()
            .ok_or("Workbench app command receiver is unavailable.")?;
        let running = self.launch_child(&app)?;
        let manager_controller = Arc::clone(self);
        thread::spawn(move || manager_controller.run_process_manager(app, receiver, running));
        Ok(())
    }

    /// Spawn the Node app inside its own job, with readers forwarding its output to the app log.
    fn launch_child(self: &Arc<Self>, app: &AppHandle) -> Result<RunningChild, String> {
        let mut child = self.spawn_child().map_err(|error| {
            self.log_launcher(&error);
            error
        })?;
        let job = match WindowsChildJob::attach(&child) {
            Ok(job) => job,
            Err(error) => {
                let message =
                    format!("Unable to contain the Workbench app process tree: {error}");
                self.log_launcher(&message);
                let _ = child.kill();
                let _ = child.wait();
                return Err(message);
            }
        };
        let stdout = child
            .stdout
            .take()
            .ok_or("Workbench app stdout was not captured.")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Workbench app stderr was not captured.")?;
        let stdin = child
            .stdin
            .take()
            .ok_or("Workbench app stdin was not captured.")?;

        self.log_launcher("Starting hidden Workbench Node app.");
        let stdout_controller = Arc::clone(self);
        let stdout_app = app.clone();
        let stdout_thread = thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(line) => stdout_controller.handle_stdout_line(&stdout_app, &line),
                    Err(error) => {
                        stdout_controller
                            .log_launcher(&format!("Workbench app stdout failed: {error}"));
                        break;
                    }
                }
            }
        });
        let stderr_log = Arc::clone(&self.log);
        let last_child_diagnostic = Arc::new(Mutex::new(None));
        let stderr_diagnostic = Arc::clone(&last_child_diagnostic);
        let stderr_thread = thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                match line {
                    Ok(line) => {
                        if let Ok(mut diagnostic) = stderr_diagnostic.lock() {
                            *diagnostic = Some(line.chars().take(500).collect::<String>());
                        }
                        write_child_log(&stderr_log, &line);
                    }
                    Err(error) => {
                        write_launcher_log(
                            &stderr_log,
                            &format!("Workbench app stderr failed: {error}"),
                        );
                        break;
                    }
                }
            }
        });

        Ok(RunningChild {
            child,
            job,
            stdin,
            stdout_thread,
            stderr_thread,
            last_child_diagnostic,
        })
    }

    fn finish(&self, app: &AppHandle, exit_code: i32) {
        self.exit_allowed.store(true, Ordering::SeqCst);
        app.exit(exit_code);
    }

    fn handle_stdout_line(&self, app: &AppHandle, line: &str) {
        let Some(payload) = line.strip_prefix(RECORD_PREFIX) else {
            write_child_log(&self.log, line);
            return;
        };
        let record = match serde_json::from_str::<DesktopRecord>(payload) {
            Ok(record) => record,
            Err(error) => {
                self.log_launcher(&format!("Rejected malformed app readiness: {error}"));
                return;
            }
        };
        match record {
            DesktopRecord::AlreadyRunning { version: 1 } => {
                self.log_launcher("Workbench app is already running outside this tray.");
                crate::report_fatal_error(
                    "Workbench is already running outside the tray.\n\nClose the existing Workbench app, then launch the tray again.",
                );
            }
            DesktopRecord::Ready {
                app_origin,
                open_browser,
                version: 1,
            } if valid_app_origin(&app_origin) => {
                let mut origin_state =
                    self.app_origin.lock().expect("app origin lock poisoned");
                let (change, open_browser) = origin_state.update(
                    app_origin.clone(),
                    open_browser || self.headless.load(Ordering::SeqCst),
                );
                drop(origin_state);
                match change {
                    AppOriginChange::Ready => {
                        if open_browser {
                            self.open_browser(app);
                        }
                    }
                    AppOriginChange::Moved => {
                        self.log_launcher(&format!("Workbench app moved to {app_origin}."));
                    }
                    AppOriginChange::Unchanged => {
                        self.log_launcher(&format!("Workbench app remains at {app_origin}."));
                    }
                }
            }
            DesktopRecord::LaunchUrl { url, version: 1 } if valid_launch_url(&url) => {
                let open = self
                    .app_origin
                    .lock()
                    .expect("app origin lock poisoned")
                    .set_launch(url.clone());
                self.log_launcher(&format!("Workbench opens at {url}."));
                if open {
                    self.open_browser(app);
                }
            }
            DesktopRecord::Restart { version: 1 } => {
                self.log_launcher("Workbench app requested a full native restart.");
                self.request_restart();
            }
            DesktopRecord::Quit { version: 1 } => self.request_quit(),
            DesktopRecord::AlreadyRunning { .. }
            | DesktopRecord::Ready { .. }
            | DesktopRecord::LaunchUrl { .. }
            | DesktopRecord::Restart { .. }
            | DesktopRecord::Quit { .. } => {
                self.log_launcher("Rejected unsupported app readiness record.");
            }
        }
    }

    fn log_launcher(&self, message: &str) {
        write_launcher_log(&self.log, message);
    }

    fn launch_url(&self) -> Option<String> {
        self.app_origin
            .lock()
            .expect("app origin lock poisoned")
            .launch_url()
    }

    fn run_process_manager(
        self: &Arc<Self>,
        app: AppHandle,
        receiver: Receiver<ManagerCommand>,
        first: RunningChild,
    ) {
        let mut running = first;
        let mut restarts = RestartHistory::default();
        loop {
            match self.supervise_child(&receiver, running) {
                ChildEnd::Exited { status, intent, diagnostic } => {
                    if intent.is_none() && !status.success() && restarts.admit(Instant::now()) {
                        self.log_launcher("Restarting the Workbench app after it exited unexpectedly.");
                        // A failed relaunch has already logged its cause; fall back to the failure dialog.
                        if let Ok(next) = self.launch_child(&app) {
                            running = next;
                            continue;
                        }
                    }
                    if let Some(failure) =
                        unexpected_child_failure(status.success(), intent, diagnostic.as_deref())
                    {
                        crate::report_fatal_error(&failure);
                    }
                    match intent {
                        Some(ShutdownIntent::Restart) => self.finish_restart(&app),
                        Some(ShutdownIntent::Quit) if status.success() => self.finish(&app, 0),
                        Some(ShutdownIntent::Quit) | None => self.finish(&app, 1),
                    }
                }
                ChildEnd::Terminated(Some(ShutdownIntent::Restart)) => self.finish_restart(&app),
                ChildEnd::Terminated(_) => self.finish(&app, 1),
            }
            return;
        }
    }

    /// Watch one child until it exits or is terminated, relaying Quit and Restart to it.
    fn supervise_child(&self, receiver: &Receiver<ManagerCommand>, running: RunningChild) -> ChildEnd {
        let RunningChild {
            mut child,
            job,
            mut stdin,
            stdout_thread,
            stderr_thread,
            last_child_diagnostic,
        } = running;
        let mut shutdown_deadline = None;
        let mut shutdown_intent = None;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    self.join_child_logs(stdout_thread, stderr_thread);
                    self.log_launcher(&format!(
                        "Workbench app exited with status {}.",
                        status.code().map_or_else(|| "unknown".into(), |code| code.to_string())
                    ));
                    let diagnostic = last_child_diagnostic
                        .lock()
                        .ok()
                        .and_then(|diagnostic| diagnostic.clone());
                    return ChildEnd::Exited { status, intent: shutdown_intent, diagnostic };
                }
                Ok(None) => {}
                Err(error) => {
                    self.log_launcher(&format!("Unable to inspect Workbench app status: {error}"));
                    let _ = job.terminate();
                    let _ = child.kill();
                    let _ = child.wait();
                    self.join_child_logs(stdout_thread, stderr_thread);
                    return ChildEnd::Terminated(None);
                }
            }

            if quit_deadline_expired(shutdown_deadline, Instant::now()) {
                let intent = shutdown_intent.expect("shutdown deadline requires an intent");
                self.log_launcher(match intent {
                    ShutdownIntent::Quit => {
                        "Workbench app missed the 10-second Quit deadline; terminating its process tree."
                    }
                    ShutdownIntent::Restart => {
                        "Workbench app missed the 10-second Restart deadline; terminating its process tree."
                    }
                });
                let _ = job.terminate();
                let _ = child.kill();
                let _ = child.wait();
                self.join_child_logs(stdout_thread, stderr_thread);
                return ChildEnd::Terminated(Some(intent));
            }

            match receiver.recv_timeout(PROCESS_POLL_INTERVAL) {
                Ok(command) if shutdown_deadline.is_none() => {
                    let intent = match command {
                        ManagerCommand::Quit => ShutdownIntent::Quit,
                        ManagerCommand::Restart => ShutdownIntent::Restart,
                    };
                    self.log_launcher(match intent {
                        ShutdownIntent::Quit => "Requesting graceful Workbench app shutdown.",
                        ShutdownIntent::Restart => {
                            "Requesting graceful Workbench app shutdown before native restart."
                        }
                    });
                    if writeln!(stdin, r#"{{"type":"quit","version":1}}"#)
                        .and_then(|_| stdin.flush())
                        .is_err()
                    {
                        self.log_launcher(match intent {
                            ShutdownIntent::Quit => {
                                "Unable to send graceful Quit; terminating the Workbench app process tree."
                            }
                            ShutdownIntent::Restart => {
                                "Unable to send graceful Restart shutdown; terminating the Workbench app process tree."
                            }
                        });
                        let _ = job.terminate();
                        let _ = child.kill();
                        let _ = child.wait();
                        self.join_child_logs(stdout_thread, stderr_thread);
                        return ChildEnd::Terminated(Some(intent));
                    }
                    shutdown_intent = Some(intent);
                    shutdown_deadline = Some(Instant::now() + QUIT_DEADLINE);
                }
                Ok(ManagerCommand::Quit | ManagerCommand::Restart)
                | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.log_launcher("Workbench app process manager command channel disconnected.");
                    let _ = job.terminate();
                    let _ = child.kill();
                    let _ = child.wait();
                    self.join_child_logs(stdout_thread, stderr_thread);
                    return ChildEnd::Terminated(None);
                }
            }
        }
    }

    fn finish_restart(&self, app: &AppHandle) {
        match self.spawn_replacement() {
            Ok(()) => {
                self.log_launcher("Started replacement Workbench tray.");
                self.finish(app, 0);
            }
            Err(error) => {
                self.log_launcher(&error);
                self.finish(app, 1);
            }
        }
    }

    fn join_child_logs(
        &self,
        stdout_thread: thread::JoinHandle<()>,
        stderr_thread: thread::JoinHandle<()>,
    ) {
        if stdout_thread.join().is_err() {
            self.log_launcher("Workbench app stdout reader failed unexpectedly.");
        }
        if stderr_thread.join().is_err() {
            self.log_launcher("Workbench app stderr reader failed unexpectedly.");
        }
    }

    fn spawn_replacement(&self) -> Result<(), String> {
        let platform = if cfg!(windows) { "windows" } else { "linux" };
        let executable = if cfg!(windows) { "workbench-tray.exe" } else { "workbench-tray" };
        let launcher_path = self
            .repository_root_path
            .join("app")
            .join("tray")
            .join("bin")
            .join(format!("{platform}-{}", if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" }))
            .join(executable);
        require_file(&launcher_path)?;
        Command::new(&launcher_path)
            .arg("--workbench-root")
            .arg(&self.repository_root_path)
            .arg("--restart-after-pid")
            .arg(std::process::id().to_string())
            .current_dir(&self.repository_root_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("Unable to start replacement Workbench tray: {error}"))
    }

    fn spawn_child(&self) -> Result<Child, String> {
        let entry_path = self.repository_root_path.join("app").join("server").join("launch.mjs");
        require_file(&entry_path)?;
        let mut command = Command::new("node");
        command
            .arg("--disable-warning=ExperimentalWarning")
            .arg(entry_path)
            .current_dir(&self.repository_root_path)
            .env("NO_COLOR", "1")
            .env("WORKBENCH_DESKTOP_PROTOCOL", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command
            .spawn()
            .map_err(|error| format!("Unable to start the Workbench Node app: {error}"))
    }
}

fn require_file(file_path: &Path) -> Result<(), String> {
    if file_path.is_file() {
        Ok(())
    } else {
        Err(format!(
            "Workbench app dependency is unavailable: {}",
            file_path.display()
        ))
    }
}

fn valid_app_origin(value: &str) -> bool {
    let Some(port) = value.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    !port.is_empty() && port.parse::<u16>().is_ok_and(|port| port > 0)
}

/// The tray hands this to the system opener, so only browser schemes with a host are accepted.
fn valid_launch_url(value: &str) -> bool {
    let rest = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"));
    rest.is_some_and(|rest| {
        !rest.is_empty()
            && !rest.starts_with('/')
            && !rest.chars().any(|character| character.is_whitespace() || character.is_control())
    })
}

fn write_child_log(log: &Arc<Mutex<RotatingLogWriter>>, line: &str) {
    if let Ok(mut log) = log.lock() {
        let _ = log.write_child_line(line);
    }
}

fn write_launcher_log(log: &Arc<Mutex<RotatingLogWriter>>, message: &str) {
    if let Ok(mut log) = log.lock() {
        let _ = log.write_launcher_line(message);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        quit_deadline_expired, unexpected_child_failure, valid_app_origin, valid_launch_url,
        AppOriginChange,
        AppOriginState, DesktopAppController, DesktopRecord, ManagerCommand, RestartHistory, ShutdownIntent,
        RESTART_LIMIT, RESTART_WINDOW,
    };
    use std::{
        sync::Arc,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn crash_restarts_stop_at_the_limit_until_the_window_passes() {
        let started = Instant::now();
        let mut history = RestartHistory::default();
        for _ in 0..RESTART_LIMIT {
            assert!(history.admit(started));
        }
        assert!(!history.admit(started + Duration::from_secs(1)));
        assert!(history.admit(started + RESTART_WINDOW));
    }

    #[test]
    fn readiness_accepts_only_bound_loopback_http_origins() {
        assert!(valid_app_origin("http://127.0.0.1:43210"));
        assert!(!valid_app_origin("http://0.0.0.0:43210"));
        assert!(!valid_app_origin("https://127.0.0.1:43210"));
        assert!(!valid_app_origin("http://127.0.0.1:0"));
        assert!(!valid_app_origin("http://127.0.0.1:not-a-port"));
    }

    #[test]
    fn only_unexpected_child_failure_needs_a_fatal_report() {
        let failure = unexpected_child_failure(false, None, Some("state is not ready"))
            .expect("unexpected failure report");
        assert!(failure.contains("state is not ready"));

        assert_eq!(unexpected_child_failure(true, None, Some("ignored")), None);
        assert_eq!(
            unexpected_child_failure(false, Some(ShutdownIntent::Quit), Some("ignored")),
            None
        );
        assert_eq!(
            unexpected_child_failure(false, Some(ShutdownIntent::Restart), Some("ignored")),
            None
        );
    }

    #[test]
    fn readiness_parses_the_versioned_desktop_wire_record() {
        let record = serde_json::from_str::<DesktopRecord>(
            r#"{"appOrigin":"http://127.0.0.1:43210","openBrowser":false,"type":"ready","version":1}"#,
        )
        .expect("ready record");
        assert!(matches!(
            record,
            DesktopRecord::Ready {
                app_origin,
                open_browser: false,
                version: 1,
            } if app_origin == "http://127.0.0.1:43210"
        ));
        assert!(matches!(
            serde_json::from_str::<DesktopRecord>(r#"{"type":"restart","version":1}"#),
            Ok(DesktopRecord::Restart { version: 1 })
        ));
    }

    #[test]
    fn later_readiness_replaces_the_tray_origin_without_restarting_startup() {
        let mut origin = AppOriginState::default();
        assert_eq!(
            origin.update("http://127.0.0.1:43210".into(), false),
            (AppOriginChange::Ready, false)
        );
        assert_eq!(
            origin.update("http://127.0.0.1:43211".into(), true),
            (AppOriginChange::Moved, false)
        );
        assert_eq!(
            origin.update("http://127.0.0.1:43211".into(), true),
            (AppOriginChange::Unchanged, false)
        );
        assert_eq!(
            origin.launch_url().as_deref(),
            Some("http://127.0.0.1:43211/launch")
        );
    }

    #[test]
    fn early_open_is_held_until_the_launch_url_arrives_and_fires_once() {
        let mut origin = AppOriginState::default();
        assert_eq!(origin.request_open(), None);
        assert_eq!(
            origin.update("http://127.0.0.1:43210".into(), false),
            (AppOriginChange::Ready, false)
        );
        assert!(origin.set_launch("https://desk.wb.inthedark.boo/launch".into()));
        assert!(!origin.set_launch("https://desk.wb.inthedark.boo/launch".into()));
        assert_eq!(
            origin.request_open().as_deref(),
            Some("https://desk.wb.inthedark.boo/launch")
        );
    }

    #[test]
    fn random_ready_open_lands_on_the_announced_url() {
        let mut origin = AppOriginState::default();
        assert_eq!(
            origin.update("http://127.0.0.1:43210".into(), true),
            (AppOriginChange::Ready, false)
        );
        assert!(origin.set_launch("http://127.0.0.1:43210/launch".into()));

        let mut announced_first = AppOriginState::default();
        assert!(!announced_first.set_launch("http://100.80.0.2:8080/launch".into()));
        assert_eq!(
            announced_first.update("http://127.0.0.1:43210".into(), true),
            (AppOriginChange::Ready, true)
        );
    }

    #[test]
    fn copy_falls_back_to_the_loopback_launcher_until_announced() {
        let mut origin = AppOriginState::default();
        assert_eq!(origin.launch_url(), None);
        origin.update("http://127.0.0.1:43210".into(), false);
        assert_eq!(
            origin.launch_url().as_deref(),
            Some("http://127.0.0.1:43210/launch")
        );
        origin.set_launch("http://100.80.0.2:8080/launch".into());
        origin.update("http://127.0.0.1:43211".into(), false);
        assert_eq!(
            origin.launch_url().as_deref(),
            Some("http://100.80.0.2:8080/launch")
        );
    }

    #[test]
    fn launch_urls_accept_only_browser_addresses() {
        assert!(valid_launch_url("https://desk.wb.inthedark.boo/launch"));
        assert!(valid_launch_url("http://127.0.0.1:43210/launch"));
        assert!(!valid_launch_url("file:///etc/passwd"));
        assert!(!valid_launch_url("https://"));
        assert!(!valid_launch_url("https:///launch"));
        assert!(!valid_launch_url("https://desk/launch now"));
        assert!(matches!(
            serde_json::from_str::<DesktopRecord>(
                r#"{"type":"launchUrl","url":"https://desk.wb.inthedark.boo/launch","version":1}"#
            ),
            Ok(DesktopRecord::LaunchUrl { url, version: 1 }) if url == "https://desk.wb.inthedark.boo/launch"
        ));
    }

    #[test]
    fn repeated_quit_requests_emit_one_manager_command() {
        let root = std::env::temp_dir().join(format!(
            "workbench-tray-quit-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock")
                .as_nanos()
        ));
        let controller = Arc::new(DesktopAppController::new(root.clone()).expect("controller"));
        let receiver = controller
            .command_receiver
            .lock()
            .expect("receiver lock")
            .take()
            .expect("receiver");
        controller.request_quit();
        controller.request_quit();
        assert!(matches!(receiver.recv(), Ok(ManagerCommand::Quit)));
        assert!(receiver.try_recv().is_err());
        drop(controller);
        std::fs::remove_dir_all(root).expect("remove controller fixture");
    }

    #[test]
    fn first_restart_or_quit_request_owns_shutdown() {
        let root = std::env::temp_dir().join(format!(
            "workbench-tray-restart-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock")
                .as_nanos()
        ));
        let controller = Arc::new(DesktopAppController::new(root.clone()).expect("controller"));
        let receiver = controller
            .command_receiver
            .lock()
            .expect("receiver lock")
            .take()
            .expect("receiver");
        controller.request_restart();
        controller.request_quit();
        assert!(matches!(receiver.recv(), Ok(ManagerCommand::Restart)));
        assert!(receiver.try_recv().is_err());
        drop(controller);
        std::fs::remove_dir_all(root).expect("remove controller fixture");
    }

    #[test]
    fn quit_deadline_waits_before_expiry_and_forces_at_expiry() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(10);
        assert!(!quit_deadline_expired(Some(deadline), now));
        assert!(quit_deadline_expired(Some(deadline), deadline));
        assert!(!quit_deadline_expired(None, deadline));
    }

    #[test]
    fn app_bootstrap_runs_without_installed_dependencies() {
        let root = std::env::temp_dir().join(format!(
            "workbench-tray-bootstrap-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).expect("system clock").as_nanos()
        ));
        std::fs::create_dir_all(root.join("app/server")).expect("create bootstrap fixture");
        std::fs::write(root.join("app/server/launch.mjs"),
            "process.stdout.write(`${process.env.NO_COLOR}:${process.env.WORKBENCH_DESKTOP_PROTOCOL}`);")
            .expect("write bootstrap fixture");
        let controller = DesktopAppController::new(root.clone()).expect("controller");
        let child = controller.spawn_child().expect("spawn builtins-only bootstrap");
        let output = child.wait_with_output().expect("read bootstrap result");
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).expect("utf8"), "1:1");
        drop(controller);
        std::fs::remove_dir_all(root).expect("remove bootstrap fixture");
    }
}
