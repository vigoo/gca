use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use clap::Parser;
use coding_agent_client::{CodingAgent, HistoryEntry, ThreadId, ThreadInfo};

mod host_run;
mod http_server;
use crossterm::{
    event::{
        self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEventKind, MouseEventKind,
    },
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use futures_util::{SinkExt, StreamExt, TryStreamExt};
use ratatui::{
    Frame, Terminal,
    backend::CrosstermBackend,
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span, Text},
    widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap},
};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tui_markdown::StyleSheet;

#[derive(Parser)]
#[command(name = "gca", about = "Golem Coding Agent TUI")]
struct Cli {
    /// Repository URL
    repository: Option<String>,
    /// Branch name
    branch: Option<String>,
    /// Readonly mode (uses phantom agent)
    #[arg(long)]
    readonly: bool,
    /// Root directory where Golem stores agent filesystems
    #[arg(long)]
    agent_filesystem_root: Option<PathBuf>,
    /// Root directory for mirrored agent filesystem
    #[arg(long)]
    mirror_root: Option<PathBuf>,
}

#[derive(Debug, Clone)]
struct AgentStyleSheet;

impl StyleSheet for AgentStyleSheet {
    fn heading(&self, level: u8) -> Style {
        match level {
            1 => Style::new()
                .fg(Color::White)
                .bg(Color::Magenta)
                .bold()
                .underlined(),
            2 => Style::new().fg(Color::Magenta).bold(),
            3 => Style::new().fg(Color::LightMagenta).bold().italic(),
            _ => Style::new().fg(Color::LightMagenta).italic(),
        }
    }

    fn code(&self) -> Style {
        Style::new().fg(Color::LightYellow).bg(Color::DarkGray)
    }

    fn link(&self) -> Style {
        Style::new().fg(Color::LightBlue).underlined()
    }

    fn blockquote(&self) -> Style {
        Style::new().fg(Color::LightCyan).italic()
    }

    fn heading_meta(&self) -> Style {
        Style::new().dim()
    }

    fn metadata_block(&self) -> Style {
        Style::new().fg(Color::Yellow)
    }
}

struct RenderedMarkdown {
    _source: String,
    lines: Vec<Line<'static>>,
}

enum Message {
    User(String),
    System(String),
    Agent(RenderedMarkdown),
    Error(String),
    Pending(usize),
    LogEvent(String),
    HostRun(String),
}

struct ThreadSelector {
    threads: Vec<ThreadInfo>,
    list_state: ListState,
}

impl ThreadSelector {
    fn new(threads: Vec<ThreadInfo>) -> Self {
        let mut list_state = ListState::default();
        if !threads.is_empty() {
            list_state.select(Some(0));
        }
        Self {
            threads,
            list_state,
        }
    }

    fn next(&mut self) {
        if self.threads.is_empty() {
            return;
        }
        let i = self.list_state.selected().map_or(0, |i| {
            if i >= self.threads.len() - 1 {
                0
            } else {
                i + 1
            }
        });
        self.list_state.select(Some(i));
    }

    fn previous(&mut self) {
        if self.threads.is_empty() {
            return;
        }
        let i = self.list_state.selected().map_or(0, |i| {
            if i == 0 {
                self.threads.len() - 1
            } else {
                i - 1
            }
        });
        self.list_state.select(Some(i));
    }

    fn selected_thread(&self) -> Option<&ThreadInfo> {
        self.list_state.selected().and_then(|i| self.threads.get(i))
    }
}

struct App {
    repo: String,
    branch: String,
    input: String,
    messages: Vec<Message>,
    should_quit: bool,
    pending: bool,
    tick: usize,
    scroll_offset: u16,
    auto_scroll: bool,
    thread_selector: Option<ThreadSelector>,
    /// When true, the next Threads response opens the selector popup
    select_thread_on_list: bool,
}

impl App {
    fn new(repo: String, branch: String) -> Self {
        Self {
            repo,
            branch,
            input: String::new(),
            messages: Vec::new(),
            should_quit: false,
            pending: false,
            tick: 0,
            scroll_offset: 0,
            auto_scroll: true,
            thread_selector: None,
            select_thread_on_list: false,
        }
    }
}

async fn resolve_environment_id(app_name: &str, env_name: &str) -> anyhow::Result<String> {
    let base_url = CodingAgent::worker_service_url();
    let auth_token = CodingAgent::auth_token();
    let client = reqwest_middleware::ClientWithMiddleware::from(
        reqwest_middleware::reqwest::Client::builder()
            .build()
            .unwrap(),
    );
    let context = golem_client::Context {
        client,
        base_url,
        security_token: auth_token,
    };
    let api = golem_client::api::RegistryServiceClientLive { context };
    let page = golem_client::api::RegistryServiceClient::list_visible_environments(
        &api,
        None,
        Some(app_name),
        Some(env_name),
    )
    .await
    .map_err(|e| anyhow::anyhow!("Failed to list environments: {e}"))?;

    let env = page
        .values
        .into_iter()
        .find(|e| e.environment.name.0 == env_name)
        .ok_or_else(|| {
            anyhow::anyhow!("Environment '{env_name}' not found for app '{app_name}'")
        })?;

    Ok(env.environment.id.0.to_string())
}

fn prompt_input(question: &str) -> String {
    eprint!("{question}: ");
    let mut input = String::new();
    io::stdin()
        .read_line(&mut input)
        .expect("failed to read input");
    input.trim().to_string()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();

    let repo = cli
        .repository
        .unwrap_or_else(|| prompt_input("Repository URL"));
    let branch = cli.branch.unwrap_or_else(|| prompt_input("Branch name"));

    let app_name = "gca-agents";
    let env_name = "local";

    coding_agent_client::configure(golem_client::bridge::GolemServer::Local, app_name, env_name);

    // Resolve environment name to environment ID for filesystem path construction
    let env_id = resolve_environment_id(app_name, env_name).await?;

    // Start HTTP server for host-side command execution
    let (host_run_tx, host_run_rx) = mpsc::unbounded_channel::<String>();
    let http_handle = if let (Some(agent_fs_root), Some(mirror_root)) =
        (cli.agent_filesystem_root, cli.mirror_root)
    {
        let handle = http_server::start(
            http_server::ServerConfig {
                agent_filesystem_root: agent_fs_root,
                mirror_root,
                env_id: env_id.clone(),
            },
            host_run_tx,
        )
        .await?;
        Some(handle)
    } else {
        None
    };

    let host_http_port = http_handle.as_ref().map(|h| h.port() as f64);

    let client = if cli.readonly {
        CodingAgent::new_phantom_with_config(repo.clone(), branch.clone(), host_http_port).await?
    } else {
        CodingAgent::get_with_config(repo.clone(), branch.clone(), host_http_port).await?
    };

    // Bind agent identity to the HTTP server
    if let Some(ref handle) = http_handle {
        let agent_id = client.agent_id();
        handle.set_agent(&agent_id.component_id.0.to_string(), &agent_id.agent_id)?;
    }

    let mut app = App::new(repo, branch);

    // Install panic hook to restore terminal on panic
    let original_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        let _ = disable_raw_mode();
        let _ = execute!(io::stdout(), LeaveAlternateScreen, DisableMouseCapture);
        original_hook(panic_info);
    }));

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen, EnableMouseCapture)?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let client = Arc::new(client);
    let result = run_app(&mut terminal, &mut app, client, host_run_rx).await;

    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        LeaveAlternateScreen,
        DisableMouseCapture
    )?;

    result
}

#[derive(Debug, Clone, serde::Deserialize)]
#[allow(dead_code)]
enum AgentEvent {
    StdOut {
        timestamp: serde_json::Value,
        bytes: Vec<u8>,
    },
    StdErr {
        timestamp: serde_json::Value,
        bytes: Vec<u8>,
    },
    Log {
        timestamp: serde_json::Value,
        level: String,
        context: String,
        message: String,
    },
    InvocationStart {
        timestamp: serde_json::Value,
        function: String,
        idempotency_key: serde_json::Value,
    },
    InvocationFinished {
        timestamp: serde_json::Value,
        function: String,
        idempotency_key: serde_json::Value,
    },
    PluginError {
        timestamp: serde_json::Value,
        plugin_name: String,
        message: String,
    },
    ClientLagged {
        number_of_missed_messages: u64,
    },
}

fn spawn_log_stream(client: &CodingAgent, log_tx: mpsc::UnboundedSender<String>) {
    let base_url = CodingAgent::worker_service_url();
    let auth_token = match CodingAgent::auth_token() {
        golem_client::Security::Bearer(token) => token,
        golem_client::Security::Empty => String::new(),
    };
    let agent_id = client.agent_id();
    let component_id = agent_id.component_id.0.to_string();
    let agent_name = agent_id.agent_id.clone();

    tokio::spawn(async move {
        loop {
            match connect_log_stream(&base_url, &auth_token, &component_id, &agent_name, &log_tx)
                .await
            {
                Ok(()) => break,
                Err(_) => {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        }
    });
}

async fn connect_log_stream(
    base_url: &url::Url,
    auth_token: &str,
    component_id: &str,
    agent_name: &str,
    log_tx: &mpsc::UnboundedSender<String>,
) -> anyhow::Result<()> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let mut url = base_url.clone();
    let ws_scheme = if url.scheme() == "http" { "ws" } else { "wss" };
    url.set_scheme(ws_scheme)
        .map_err(|()| anyhow::anyhow!("Failed to set ws scheme"))?;
    url.path_segments_mut()
        .map_err(|()| anyhow::anyhow!("Failed to set url path"))?
        .push("v1")
        .push("components")
        .push(component_id)
        .push("workers")
        .push(agent_name)
        .push("connect");

    let mut request = url.to_string().into_client_request()?;
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {auth_token}").parse()?);

    let (ws_stream, _) =
        tokio_tungstenite::connect_async_tls_with_config(request, None, false, None).await?;

    let (mut write, read) = ws_stream.split();

    let log_tx2 = log_tx.clone();
    let mut read_task = tokio::spawn(async move {
        let _ = read
            .try_for_each(|msg| {
                let log_tx = log_tx2.clone();
                async move {
                    if let Some(event) = parse_agent_event(msg) {
                        let text = format_agent_event(&event);
                        if !text.is_empty() {
                            let _ = log_tx.send(text);
                        }
                    }
                    Ok(())
                }
            })
            .await;
    });

    let mut ping_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        let mut cnt: i64 = 1;
        loop {
            interval.tick().await;
            if write
                .send(WsMessage::Ping(
                    Bytes::from(cnt.to_ne_bytes().to_vec()).into(),
                ))
                .await
                .is_err()
            {
                break;
            }
            cnt += 1;
        }
    });

    tokio::select! {
        _ = &mut read_task => {
            ping_task.abort();
        }
        _ = &mut ping_task => {
            read_task.abort();
        }
    }

    Ok(())
}

fn parse_agent_event(msg: WsMessage) -> Option<AgentEvent> {
    match msg {
        WsMessage::Text(s) => serde_json::from_str(s.as_str()).ok(),
        WsMessage::Binary(data) => serde_json::from_slice(data.as_slice()).ok(),
        _ => None,
    }
}

fn format_agent_event(event: &AgentEvent) -> String {
    match event {
        AgentEvent::StdOut { bytes, .. } => {
            let s = String::from_utf8_lossy(bytes);
            if s.trim().is_empty() {
                String::new()
            } else {
                format!("[stdout] {}", s.trim())
            }
        }
        AgentEvent::StdErr { bytes, .. } => {
            let s = String::from_utf8_lossy(bytes);
            if s.trim().is_empty() {
                String::new()
            } else {
                format!("[stderr] {}", s.trim())
            }
        }
        AgentEvent::Log {
            level,
            context,
            message,
            ..
        } => {
            format!("[{level:?}] [{context}] {message}")
        }
        AgentEvent::InvocationStart { function, .. } => {
            format!("[invoke] STARTED {function}")
        }
        AgentEvent::InvocationFinished { function, .. } => {
            format!("[invoke] FINISHED {function}")
        }
        AgentEvent::PluginError {
            plugin_name,
            message,
            ..
        } => {
            format!("[plugin:{plugin_name}] {message}")
        }
        AgentEvent::ClientLagged {
            number_of_missed_messages,
        } => {
            format!("[stream] missed {number_of_missed_messages} messages")
        }
    }
}

enum AgentResponse {
    Prompt(String),
    Threads(Vec<ThreadInfo>),
    Archived(String),
    Handoff(ThreadId),
    NewThread(ThreadId),
    ActivatedThread,
    History(Vec<HistoryEntry>),
    Err(String),
}

enum Command {
    Prompt(String),
    ListThreads,
    ActivateThread,
    NewThread,
    ArchiveThread,
    Handoff(String),
    Exit,
}

fn parse_command(input: &str) -> Command {
    if input == "/exit" || input == "/quit" {
        Command::Exit
    } else if input == "/listThreads" {
        Command::ListThreads
    } else if input == "/activateThread" {
        Command::ActivateThread
    } else if input == "/newThread" {
        Command::NewThread
    } else if input == "/archiveThread" {
        Command::ArchiveThread
    } else if let Some(goal) = input.strip_prefix("/handoff ") {
        let goal = goal.trim();
        if goal.is_empty() {
            Command::Prompt(input.to_string())
        } else {
            Command::Handoff(goal.to_string())
        }
    } else {
        Command::Prompt(input.to_string())
    }
}

fn spawn_agent<F>(client: &Arc<CodingAgent>, tx: &mpsc::UnboundedSender<AgentResponse>, f: F)
where
    F: FnOnce(Arc<CodingAgent>) -> std::pin::Pin<Box<dyn Future<Output = AgentResponse> + Send>>
        + Send
        + 'static,
{
    let client = Arc::clone(client);
    let tx = tx.clone();
    tokio::spawn(async move {
        let result = f(client).await;
        let _ = tx.send(result);
    });
}

fn spawn_fetch_history(
    app: &mut App,
    client: &Arc<CodingAgent>,
    resp_tx: &mpsc::UnboundedSender<AgentResponse>,
) {
    app.messages.push(Message::Pending(0));
    app.pending = true;
    app.auto_scroll = true;
    spawn_agent(client, resp_tx, |c| {
        Box::pin(async move {
            match c.get_history().await {
                Ok(h) => AgentResponse::History(h),
                Err(e) => AgentResponse::Err(e.to_string()),
            }
        })
    });
}

fn rebuild_messages_from_history(history: Vec<HistoryEntry>) -> Vec<Message> {
    history
        .into_iter()
        .map(|entry| match entry {
            HistoryEntry::User(text) => Message::User(text),
            HistoryEntry::Assistant(text) => {
                let lines = render_markdown(&text);
                Message::Agent(RenderedMarkdown {
                    _source: text,
                    lines,
                })
            }
        })
        .collect()
}

fn thread_display_name(info: &ThreadInfo) -> &str {
    info.summary
        .as_deref()
        .or(info.topic.as_deref())
        .unwrap_or("new thread")
}

async fn run_app(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    app: &mut App,
    client: Arc<CodingAgent>,
    mut host_run_rx: mpsc::UnboundedReceiver<String>,
) -> anyhow::Result<()> {
    let (resp_tx, mut resp_rx) = mpsc::unbounded_channel::<AgentResponse>();
    let (log_tx, mut log_rx) = mpsc::unbounded_channel::<String>();

    // Spawn a dedicated blocking thread for terminal event reading
    let (term_ev_tx, mut term_ev_rx) = mpsc::unbounded_channel::<Event>();
    tokio::task::spawn_blocking(move || {
        loop {
            match event::read() {
                Ok(ev) => {
                    if term_ev_tx.send(ev).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Tick interval for spinner animation
    let mut tick_interval = tokio::time::interval(Duration::from_millis(100));

    spawn_log_stream(&client, log_tx);

    // Fetch history for the initial active thread
    spawn_fetch_history(app, &client, &resp_tx);

    loop {
        terminal.draw(|f| ui(f, app))?;

        // Wait for any event via select!
        tokio::select! {
            ev = term_ev_rx.recv() => {
                if let Some(ev) = ev {
                    handle_terminal_event(app, &client, &resp_tx, ev);
                }
            }
            response = resp_rx.recv() => {
                if let Some(response) = response {
                    handle_agent_response(app, &client, &resp_tx, response);
                }
            }
            log_line = log_rx.recv(), if app.pending => {
                if let Some(log_line) = log_line {
                    insert_before_pending(&mut app.messages, Message::LogEvent(log_line));
                }
            }
            run_line = host_run_rx.recv(), if app.pending => {
                if let Some(run_line) = run_line {
                    insert_before_pending(&mut app.messages, Message::HostRun(run_line));
                }
            }
            _ = tick_interval.tick(), if app.pending => {
                app.tick += 1;
                if let Some(Message::Pending(_)) = app.messages.last() {
                    if let Some(last) = app.messages.last_mut() {
                        *last = Message::Pending(app.tick);
                    }
                }
            }
        }

        // Drain any additional queued events without blocking
        while let Ok(ev) = term_ev_rx.try_recv() {
            handle_terminal_event(app, &client, &resp_tx, ev);
        }
        while let Ok(response) = resp_rx.try_recv() {
            handle_agent_response(app, &client, &resp_tx, response);
        }
        if app.pending {
            while let Ok(log_line) = log_rx.try_recv() {
                insert_before_pending(&mut app.messages, Message::LogEvent(log_line));
            }
            while let Ok(run_line) = host_run_rx.try_recv() {
                insert_before_pending(&mut app.messages, Message::HostRun(run_line));
            }
        }

        if app.should_quit {
            return Ok(());
        }
    }
}

fn insert_before_pending(messages: &mut Vec<Message>, msg: Message) {
    let insert_pos = messages.len().saturating_sub(1);
    if matches!(messages.last(), Some(Message::Pending(_))) {
        messages.insert(insert_pos, msg);
    } else {
        messages.push(msg);
    }
}

fn handle_agent_response(
    app: &mut App,
    client: &Arc<CodingAgent>,
    resp_tx: &mpsc::UnboundedSender<AgentResponse>,
    response: AgentResponse,
) {
    // Remove log events, host run output, and pending spinner
    app.messages.retain(|m| {
        !matches!(
            m,
            Message::LogEvent(_) | Message::HostRun(_) | Message::Pending(_)
        )
    });
    app.pending = false;
    app.auto_scroll = true;

    match response {
        AgentResponse::Prompt(text) => {
            let rendered = render_markdown(&text);
            app.messages.push(Message::Agent(RenderedMarkdown {
                _source: text,
                lines: rendered,
            }));
        }
        AgentResponse::Threads(threads) => {
            if app.select_thread_on_list {
                app.select_thread_on_list = false;
                let active: Vec<_> = threads.into_iter().filter(|t| !t.archived).collect();
                if active.is_empty() {
                    app.messages
                        .push(Message::System("No active threads.".to_string()));
                } else {
                    app.thread_selector = Some(ThreadSelector::new(active));
                }
            } else {
                let count = threads.len();
                let active_count = threads.iter().filter(|t| !t.archived).count();
                app.messages.push(Message::System(format!(
                    "Found {count} threads ({active_count} active)"
                )));
                for t in &threads {
                    let display = thread_display_name(t);
                    let status = if t.archived { " [archived]" } else { "" };
                    app.messages.push(Message::System(format!(
                        "  {}{status} - {display}",
                        t.id.id
                    )));
                }
            }
        }
        AgentResponse::Archived(new_thread_id) => {
            app.messages.push(Message::System(format!(
                "Thread archived. New thread: {new_thread_id}"
            )));
            // After archiving, open thread selector
            app.select_thread_on_list = true;
            app.messages.push(Message::Pending(0));
            app.pending = true;
            spawn_agent(client, resp_tx, |c| {
                Box::pin(async move {
                    match c.list_threads().await {
                        Ok(threads) => AgentResponse::Threads(threads),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        AgentResponse::Handoff(thread_id) => {
            app.messages.push(Message::System(format!(
                "Handed off to thread: {}",
                thread_id.id
            )));
            spawn_fetch_history(app, client, resp_tx);
        }
        AgentResponse::NewThread(thread_id) => {
            app.messages.push(Message::System(format!(
                "New thread created: {}",
                thread_id.id
            )));
            spawn_fetch_history(app, client, resp_tx);
        }
        AgentResponse::ActivatedThread => {
            app.messages
                .push(Message::System("Thread activated.".to_string()));
            spawn_fetch_history(app, client, resp_tx);
        }
        AgentResponse::History(history) => {
            app.messages = rebuild_messages_from_history(history);
        }
        AgentResponse::Err(e) => {
            app.messages.push(Message::Error(e));
            app.select_thread_on_list = false;
        }
    }
}

fn handle_terminal_event(
    app: &mut App,
    client: &Arc<CodingAgent>,
    resp_tx: &mpsc::UnboundedSender<AgentResponse>,
    ev: Event,
) {
    // If thread selector is open, route events there
    if app.thread_selector.is_some() {
        match ev {
            Event::Key(key) if key.kind == KeyEventKind::Press => match key.code {
                KeyCode::Esc => {
                    app.thread_selector = None;
                }
                KeyCode::Up => {
                    app.thread_selector.as_mut().unwrap().previous();
                }
                KeyCode::Down => {
                    app.thread_selector.as_mut().unwrap().next();
                }
                KeyCode::Enter => {
                    let selected = app
                        .thread_selector
                        .as_ref()
                        .and_then(|s| s.selected_thread().cloned());
                    app.thread_selector = None;
                    if let Some(thread) = selected {
                        app.messages.push(Message::System(format!(
                            "Activating thread: {}",
                            thread.id.id
                        )));
                        app.messages.push(Message::Pending(0));
                        app.pending = true;
                        app.auto_scroll = true;
                        let thread_id = thread.id.clone();
                        spawn_agent(client, resp_tx, move |c| {
                            Box::pin(async move {
                                match c.activate_thread(thread_id).await {
                                    Ok(()) => AgentResponse::ActivatedThread,
                                    Err(e) => AgentResponse::Err(e.to_string()),
                                }
                            })
                        });
                    }
                }
                _ => {}
            },
            Event::Mouse(mouse) => match mouse.kind {
                MouseEventKind::ScrollUp => {
                    app.thread_selector.as_mut().unwrap().previous();
                }
                MouseEventKind::ScrollDown => {
                    app.thread_selector.as_mut().unwrap().next();
                }
                _ => {}
            },
            _ => {}
        }
        return;
    }

    // Normal mode
    match ev {
        Event::Key(key) => {
            if key.kind != KeyEventKind::Press {
                return;
            }
            match key.code {
                KeyCode::Enter => {
                    let input = std::mem::take(&mut app.input);
                    let trimmed = input.trim().to_string();
                    if trimmed.is_empty() {
                        return;
                    }
                    handle_command(app, client, resp_tx, &trimmed);
                }
                KeyCode::Char('c')
                    if key.modifiers.contains(event::KeyModifiers::CONTROL) =>
                {
                    app.should_quit = true;
                }
                KeyCode::Char(c) => {
                    app.input.push(c);
                    app.auto_scroll = true;
                }
                KeyCode::Backspace => {
                    app.input.pop();
                    app.auto_scroll = true;
                }
                KeyCode::Esc => {
                    app.should_quit = true;
                }
                _ => {}
            }
        }
        Event::Mouse(mouse) => match mouse.kind {
            MouseEventKind::ScrollUp => {
                app.scroll_offset = app.scroll_offset.saturating_sub(3);
                app.auto_scroll = false;
            }
            MouseEventKind::ScrollDown => {
                app.scroll_offset = app.scroll_offset.saturating_add(3);
            }
            _ => {}
        },
        _ => {}
    }
}

fn handle_command(
    app: &mut App,
    client: &Arc<CodingAgent>,
    resp_tx: &mpsc::UnboundedSender<AgentResponse>,
    input: &str,
) {
    if app.pending {
        return;
    }
    match parse_command(input) {
        Command::Exit => {
            app.should_quit = true;
        }
        Command::Prompt(text) => {
            app.messages.push(Message::User(text.clone()));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, move |c| {
                Box::pin(async move {
                    match c.send_prompt(text).await {
                        Ok(r) => AgentResponse::Prompt(r),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        Command::ListThreads => {
            app.messages.push(Message::User("/listThreads".to_string()));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, |c| {
                Box::pin(async move {
                    match c.list_threads().await {
                        Ok(t) => AgentResponse::Threads(t),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        Command::ActivateThread => {
            app.messages
                .push(Message::User("/activateThread".to_string()));
            app.select_thread_on_list = true;
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, |c| {
                Box::pin(async move {
                    match c.list_threads().await {
                        Ok(t) => AgentResponse::Threads(t),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        Command::NewThread => {
            app.messages.push(Message::User("/newThread".to_string()));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, |c| {
                Box::pin(async move {
                    match c.new_thread().await {
                        Ok(t) => AgentResponse::NewThread(t),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        Command::ArchiveThread => {
            app.messages
                .push(Message::User("/archiveThread".to_string()));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, |c| {
                Box::pin(async move {
                    match c.archive_thread().await {
                        Ok(r) => AgentResponse::Archived(r),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
        Command::Handoff(goal) => {
            app.messages.push(Message::User(format!("/handoff {goal}")));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, move |c| {
                Box::pin(async move {
                    match c.handoff(goal).await {
                        Ok(thread_id) => AgentResponse::Handoff(thread_id),
                        Err(e) => AgentResponse::Err(e.to_string()),
                    }
                })
            });
        }
    }
}

fn render_markdown(source: &str) -> Vec<Line<'static>> {
    let options = tui_markdown::Options::new(AgentStyleSheet);
    let text = tui_markdown::from_str_with_options(source, &options);
    text.lines
        .into_iter()
        .map(|line| {
            let spans: Vec<Span<'static>> = line
                .spans
                .into_iter()
                .map(|span| Span::styled(span.content.into_owned(), span.style))
                .collect();
            Line::from(spans)
        })
        .collect()
}

const SPINNER_FRAMES: &[&str] = &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

fn ui(f: &mut Frame, app: &mut App) {
    let title = format!(" {} @ {} ", app.repo, app.branch);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(1), Constraint::Length(5)])
        .split(f.area());

    let mut lines: Vec<Line> = Vec::new();
    for msg in &app.messages {
        match msg {
            Message::User(text) => {
                lines.push(Line::from(vec![
                    Span::styled(
                        "> ",
                        Style::default()
                            .fg(Color::Green)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(text.clone(), Style::default().fg(Color::Green)),
                ]));
            }
            Message::System(text) => {
                lines.push(Line::styled(text.clone(), Style::default().fg(Color::Cyan)));
            }
            Message::Agent(md) => {
                for line in &md.lines {
                    lines.push(line.clone());
                }
                lines.push(Line::raw(""));
            }
            Message::Error(text) => {
                lines.push(Line::styled(
                    format!("[error] {text}"),
                    Style::default().fg(Color::Red),
                ));
            }
            Message::LogEvent(text) => {
                lines.push(Line::styled(
                    text.clone(),
                    Style::default().fg(Color::DarkGray),
                ));
            }
            Message::HostRun(text) => {
                lines.push(Line::styled(
                    text.clone(),
                    Style::default().fg(Color::Yellow),
                ));
            }
            Message::Pending(tick) => {
                let frame = SPINNER_FRAMES[tick % SPINNER_FRAMES.len()];
                lines.push(Line::styled(
                    format!("{frame} Waiting for agent..."),
                    Style::default().fg(Color::Yellow),
                ));
            }
        }
    }

    let visible_height = chunks[0].height.saturating_sub(2) as usize;
    let content_width = chunks[0].width.saturating_sub(2) as usize;
    let total_visual_lines: usize = lines
        .iter()
        .map(|line| {
            if content_width == 0 {
                return 1;
            }
            let line_width: usize = line.spans.iter().map(|s| s.content.len()).sum();
            1.max(line_width.div_ceil(content_width))
        })
        .sum();
    let max_scroll = total_visual_lines.saturating_sub(visible_height) as u16;

    if app.auto_scroll {
        app.scroll_offset = max_scroll;
    } else {
        app.scroll_offset = app.scroll_offset.min(max_scroll);
    }

    let messages_panel = Paragraph::new(Text::from(lines))
        .block(Block::default().borders(Borders::ALL).title(title))
        .wrap(Wrap { trim: false })
        .scroll((app.scroll_offset, 0));
    f.render_widget(messages_panel, chunks[0]);

    let input_panel = Paragraph::new(app.input.as_str())
        .block(
            Block::default()
                .borders(Borders::ALL)
                .title(" Input ")
                .border_style(Style::default().fg(Color::Cyan)),
        )
        .wrap(Wrap { trim: false });
    f.render_widget(input_panel, chunks[1]);

    let cursor_x = chunks[1].x + app.input.len() as u16 + 1;
    let cursor_y = chunks[1].y + 1;
    f.set_cursor_position((cursor_x, cursor_y));

    // Thread selector popup
    if let Some(selector) = &mut app.thread_selector {
        let area = centered_rect(60, 60, f.area());

        let items: Vec<ListItem> = selector
            .threads
            .iter()
            .map(|t| {
                let display = thread_display_name(t);
                ListItem::new(Line::from(vec![
                    Span::styled(&t.id.id, Style::default().fg(Color::Yellow)),
                    Span::raw(" - "),
                    Span::styled(display, Style::default().fg(Color::White)),
                ]))
            })
            .collect();

        let list = List::new(items)
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .title(" Select Thread (↑↓ Enter/Esc) ")
                    .border_style(Style::default().fg(Color::Yellow)),
            )
            .highlight_style(
                Style::default()
                    .fg(Color::Black)
                    .bg(Color::Yellow)
                    .add_modifier(Modifier::BOLD),
            )
            .highlight_symbol("▶ ");

        f.render_widget(Clear, area);
        f.render_stateful_widget(list, area, &mut selector.list_state);
    }
}

fn centered_rect(percent_x: u16, percent_y: u16, area: Rect) -> Rect {
    let vertical = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - percent_y) / 2),
            Constraint::Percentage(percent_y),
            Constraint::Percentage((100 - percent_y) / 2),
        ])
        .split(area);

    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - percent_x) / 2),
            Constraint::Percentage(percent_x),
            Constraint::Percentage((100 - percent_x) / 2),
        ])
        .split(vertical[1])[1]
}
