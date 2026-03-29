use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use coding_agent_client::{CodingAgent, ThreadInfo};
use crossterm::{
    event::{
        self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEventKind,
        MouseEventKind,
    },
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use ratatui::{
    Frame, Terminal,
    backend::CrosstermBackend,
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span, Text},
    widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap},
};
use tokio::sync::mpsc;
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
            if i >= self.threads.len() - 1 { 0 } else { i + 1 }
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
        self.list_state
            .selected()
            .and_then(|i| self.threads.get(i))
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

    coding_agent_client::configure(
        golem_client::bridge::GolemServer::Local,
        "gca-agents",
        "local",
    );

    let client = if cli.readonly {
        CodingAgent::new_phantom(repo.clone(), branch.clone()).await?
    } else {
        CodingAgent::get(repo.clone(), branch.clone()).await?
    };

    let mut app = App::new(repo, branch);

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen, EnableMouseCapture)?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let client = Arc::new(client);
    let result = run_app(&mut terminal, &mut app, client).await;

    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        LeaveAlternateScreen,
        DisableMouseCapture
    )?;

    result
}

enum AgentResponse {
    Prompt(String),
    Threads(Vec<ThreadInfo>),
    Archived(String),
    Handoff(String),
    ActivatedThread,
    Err(String),
}

enum Command {
    Prompt(String),
    ListThreads,
    ActivateThread,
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

async fn run_app(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    app: &mut App,
    client: Arc<CodingAgent>,
) -> anyhow::Result<()> {
    let (resp_tx, mut resp_rx) = mpsc::unbounded_channel::<AgentResponse>();

    loop {
        terminal.draw(|f| ui(f, app))?;

        // Check for completed agent responses
        while let Ok(response) = resp_rx.try_recv() {
            if matches!(app.messages.last(), Some(Message::Pending(_))) {
                app.messages.pop();
            }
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
                        let active: Vec<_> =
                            threads.into_iter().filter(|t| !t.archived).collect();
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
                            let summary = t.summary.as_deref().unwrap_or("(no summary)");
                            let status = if t.archived { " [archived]" } else { "" };
                            app.messages.push(Message::System(format!(
                                "  {}{status} - {summary}",
                                t.id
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
                    spawn_agent(&client, &resp_tx, |c| {
                        Box::pin(async move {
                            match c.list_threads().await {
                                Ok(threads) => AgentResponse::Threads(threads),
                                Err(e) => AgentResponse::Err(e.to_string()),
                            }
                        })
                    });
                }
                AgentResponse::Handoff(result) => {
                    let rendered = render_markdown(&result);
                    app.messages.push(Message::Agent(RenderedMarkdown {
                        _source: result,
                        lines: rendered,
                    }));
                }
                AgentResponse::ActivatedThread => {
                    app.messages
                        .push(Message::System("Thread activated.".to_string()));
                }
                AgentResponse::Err(e) => {
                    app.messages.push(Message::Error(e));
                    app.select_thread_on_list = false;
                }
            }
        }

        // Drain all pending events
        let mut had_events = false;
        while event::poll(Duration::ZERO)? {
            had_events = true;
            let ev = event::read()?;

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
                                    thread.id
                                )));
                                app.messages.push(Message::Pending(0));
                                app.pending = true;
                                app.auto_scroll = true;
                                let thread_id = thread.id.clone();
                                spawn_agent(&client, &resp_tx, move |c| {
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
                continue;
            }

            // Normal mode
            match ev {
                Event::Key(key) => {
                    if key.kind != KeyEventKind::Press {
                        continue;
                    }
                    match key.code {
                        KeyCode::Enter => {
                            let input = app.input.drain(..).collect::<String>();
                            let trimmed = input.trim().to_string();
                            if trimmed.is_empty() {
                                continue;
                            }
                            handle_command(app, &client, &resp_tx, &trimmed);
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

        if !had_events {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        if app.pending {
            app.tick += 1;
            if let Some(Message::Pending(_)) = app.messages.last() {
                if let Some(last) = app.messages.last_mut() {
                    *last = Message::Pending(app.tick);
                }
            }
        }

        if app.should_quit {
            return Ok(());
        }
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
            app.messages
                .push(Message::User("/listThreads".to_string()));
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
            app.messages
                .push(Message::User(format!("/handoff {goal}")));
            app.messages.push(Message::Pending(0));
            app.pending = true;
            app.auto_scroll = true;
            spawn_agent(client, resp_tx, move |c| {
                Box::pin(async move {
                    match c.handoff(goal).await {
                        Ok(r) => AgentResponse::Handoff(r),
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
                lines.push(Line::styled(
                    text.clone(),
                    Style::default().fg(Color::Cyan),
                ));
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
                let summary = t.summary.as_deref().unwrap_or("(no summary)");
                ListItem::new(Line::from(vec![
                    Span::styled(&t.id, Style::default().fg(Color::Yellow)),
                    Span::raw(" - "),
                    Span::styled(summary, Style::default().fg(Color::White)),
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
