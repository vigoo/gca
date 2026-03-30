use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, OnceCell, mpsc};

use crate::host_run;

pub struct ServerConfig {
    pub agent_filesystem_root: PathBuf,
    pub mirror_root: PathBuf,
    pub env_id: String,
}

struct AgentCtx {
    component_id: String,
    agent_id: String,
}

struct AppState {
    config: ServerConfig,
    agent: OnceCell<AgentCtx>,
    output_tx: mpsc::UnboundedSender<String>,
    run_lock: Mutex<()>,
}

pub struct HttpServerHandle {
    port: u16,
    state: Arc<AppState>,
}

impl HttpServerHandle {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn set_agent(&self, component_id: &str, agent_id: &str) -> anyhow::Result<()> {
        self.state
            .agent
            .set(AgentCtx {
                component_id: component_id.to_string(),
                agent_id: agent_id.to_string(),
            })
            .map_err(|_| anyhow::anyhow!("Agent context already set"))
    }
}

pub async fn start(
    config: ServerConfig,
    output_tx: mpsc::UnboundedSender<String>,
) -> anyhow::Result<HttpServerHandle> {
    let state = Arc::new(AppState {
        config,
        agent: OnceCell::new(),
        output_tx,
        run_lock: Mutex::new(()),
    });

    let app = Router::new()
        .route("/run", post(handle_run))
        .route("/read-output", get(handle_read_output))
        .with_state(Arc::clone(&state));

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();

    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });

    Ok(HttpServerHandle { port, state })
}

#[derive(Deserialize)]
struct RunRequest {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env_vars: Vec<(String, String)>,
    #[serde(default)]
    working_dir: Option<String>,
    timeout_secs: u64,
}

#[derive(Serialize)]
struct RunResponse {
    filename: String,
    exit_code: i32,
    size_bytes: u64,
    size_lines: usize,
}

async fn handle_run(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RunRequest>,
) -> Result<Json<RunResponse>, (StatusCode, String)> {
    let _guard = state.run_lock.lock().await;

    let agent = state.agent.get().ok_or_else(|| {
        let msg = "Agent not bound yet".to_string();
        let _ = state.output_tx.send(format!("[host-run error] {msg}"));
        (StatusCode::SERVICE_UNAVAILABLE, msg)
    })?;

    let _ = state.output_tx.send(format!(
        "[host-run] Mirroring agent filesystem to {}",
        state.config.mirror_root.display()
    ));

    host_run::mirror_filesystem(
        &state.config.agent_filesystem_root,
        &state.config.env_id,
        &agent.component_id,
        &agent.agent_id,
        &state.config.mirror_root,
    )
    .await
    .map_err(|e| {
        let msg = format!("Mirror failed: {e}");
        let _ = state.output_tx.send(format!("[host-run error] {msg}"));
        (StatusCode::INTERNAL_SERVER_ERROR, msg)
    })?;

    let env_vars: HashMap<String, String> = req.env_vars.into_iter().collect();
    let timeout = Duration::from_secs(req.timeout_secs);

    let (filename, exit_code, size_bytes, size_lines) = host_run::run_command(
        &req.command,
        &req.args,
        &env_vars,
        req.working_dir.as_deref(),
        timeout,
        &state.config.mirror_root,
        Some(state.output_tx.clone()),
    )
    .await
    .map_err(|e| {
        let msg = e.to_string();
        let _ = state.output_tx.send(format!("[host-run error] {msg}"));
        if msg.contains("not in the whitelist") {
            (StatusCode::FORBIDDEN, msg)
        } else {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Run failed: {msg}"),
            )
        }
    })?;

    let _ = state.output_tx.send(format!(
        "[host-run] Finished with exit code {exit_code} ({size_bytes} bytes, {size_lines} lines)"
    ));

    Ok(Json(RunResponse {
        filename,
        exit_code,
        size_bytes,
        size_lines,
    }))
}

#[derive(Deserialize)]
struct ReadOutputQuery {
    filename: String,
    line_start: Option<usize>,
    line_end: Option<usize>,
}

async fn handle_read_output(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ReadOutputQuery>,
) -> Result<impl IntoResponse, (StatusCode, String)> {
    let content = host_run::read_output(
        &state.config.mirror_root,
        &query.filename,
        query.line_start,
        query.line_end,
    )
    .await
    .map_err(|e| {
        if e.to_string().contains("not found") {
            (StatusCode::NOT_FOUND, e.to_string())
        } else {
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
        }
    })?;

    Ok(content)
}
