use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

fn reject_path_traversal(path: &str, label: &str) -> anyhow::Result<()> {
    use std::path::Component;
    for component in Path::new(path).components() {
        if matches!(component, Component::ParentDir) {
            bail!("{label} must not contain '..' components");
        }
    }
    Ok(())
}

/// Check that a command is allowed by the hardcoded whitelist.
///
/// Rules:
/// - `cargo` with any args is allowed
/// - Any command whose path starts with `target/` is allowed (e.g. `target/debug/my-tests`)
pub fn check_whitelist(command: &str) -> anyhow::Result<()> {
    let cmd_path = Path::new(command);

    // Allow `cargo` (bare command name)
    if command == "cargo" {
        return Ok(());
    }

    // Allow any command under `target/`
    if cmd_path
        .components()
        .next()
        .map(|c| c.as_os_str() == "target")
        .unwrap_or(false)
    {
        reject_path_traversal(command, "command")?;
        return Ok(());
    }

    bail!(
        "Command {command:?} is not in the whitelist. Allowed: `cargo` or commands under `target/`."
    )
}

/// Construct the agent filesystem source path:
/// `<agent_filesystem_root>/<env_id>/<component_id>/<url_encoded_agent_id>/`
pub fn agent_source_path(
    agent_filesystem_root: &Path,
    env_id: &str,
    component_id: &str,
    agent_id: &str,
) -> PathBuf {
    let encoded_agent_id = urlencoding::encode(agent_id);
    agent_filesystem_root
        .join(env_id)
        .join(component_id)
        .join(&*encoded_agent_id)
}

/// Mirror the agent's filesystem to the mirror root.
pub async fn mirror_filesystem(
    agent_filesystem_root: &Path,
    env_id: &str,
    component_id: &str,
    agent_id: &str,
    mirror_root: &Path,
) -> anyhow::Result<()> {
    let source = agent_source_path(agent_filesystem_root, env_id, component_id, agent_id);
    let dest = mirror_root.to_path_buf();

    if !source.exists() {
        // List what does exist to help diagnose path issues
        let mut diag = format!(
            "Agent filesystem source does not exist: {}\n  agent_filesystem_root={}\n  env_id={env_id}\n  component_id={component_id}\n  agent_id={agent_id}",
            source.display(),
            agent_filesystem_root.display(),
        );
        // Show what's in the parent directories to help debug
        let mut check = agent_filesystem_root.to_path_buf();
        for segment in [env_id, component_id] {
            check = check.join(segment);
            if check.exists() {
                if let Ok(entries) = std::fs::read_dir(&check) {
                    let names: Vec<String> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect();
                    diag.push_str(&format!("\n  {} contains: {:?}", check.display(), names));
                }
            } else {
                diag.push_str(&format!("\n  {} does not exist", check.display()));
                break;
            }
        }
        bail!("{diag}");
    }

    tokio::task::spawn_blocking(move || copy_dir_recursive(&source, &dest))
        .await
        .map_err(|e| anyhow!("Mirror task panicked: {e}"))??;

    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

/// Execute a command in the mirrored root and capture output.
///
/// Output is streamed line-by-line to `output_tx` (if provided) for live display
/// in the TUI, while also being saved to a file.
///
/// Returns `(filename, exit_code, size_bytes, size_lines)`.
pub async fn run_command(
    command: &str,
    args: &[String],
    env_vars: &HashMap<String, String>,
    working_dir: Option<&str>,
    timeout: Duration,
    mirror_root: &Path,
    output_tx: Option<mpsc::UnboundedSender<String>>,
) -> anyhow::Result<(String, i32, u64, usize)> {
    check_whitelist(command)?;

    let output_filename = format!("{}.log", uuid::Uuid::new_v4());
    let output_path = mirror_root.join(&output_filename);

    let mut cwd = mirror_root.to_path_buf();
    if let Some(wd) = working_dir {
        // Strip leading `/` so absolute paths from the agent are treated as
        // relative to the mirror root
        let wd = wd.strip_prefix('/').unwrap_or(wd);
        reject_path_traversal(wd, "working_dir")?;
        let rel = Path::new(wd);
        cwd = cwd.join(rel);
        if !cwd.starts_with(mirror_root) {
            bail!("working_dir must not escape mirror root");
        }
    }

    // Commands with a path component are resolved relative to the mirror root;
    // bare command names (like `cargo`) are executed via PATH.
    let resolved_command = if command.contains('/') || command.contains('\\') {
        reject_path_traversal(command, "command")?;
        mirror_root.join(command).to_string_lossy().into_owned()
    } else {
        command.to_string()
    };

    if let Some(ref tx) = output_tx {
        let _ = tx.send(format!("$ {command} {}", args.join(" ")));
    }

    let mut child = tokio::process::Command::new(&resolved_command)
        .args(args)
        .envs(env_vars)
        .current_dir(&cwd)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    // Both readers send to a single channel to preserve arrival order
    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();

    let line_tx_out = line_tx.clone();
    let stdout_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let _ = line_tx_out.send(line);
        }
    });

    let line_tx_err = line_tx.clone();
    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let _ = line_tx_err.send(line);
        }
    });

    // Drop our copy so the channel closes when both tasks finish
    drop(line_tx);

    let mut collected_lines: Vec<String> = Vec::new();
    let sleep = tokio::time::sleep(timeout);
    tokio::pin!(sleep);

    let mut timed_out = false;
    loop {
        tokio::select! {
            line = line_rx.recv() => {
                match line {
                    Some(line) => {
                        if let Some(ref tx) = output_tx {
                            let _ = tx.send(line.clone());
                        }
                        collected_lines.push(line);
                    }
                    None => break,
                }
            }
            _ = &mut sleep => {
                timed_out = true;
                break;
            }
        }
    }

    if timed_out {
        let timeout_msg = format!("Command timed out after {}s", timeout.as_secs());
        if let Some(ref tx) = output_tx {
            let _ = tx.send(timeout_msg.clone());
        }
        collected_lines.push(timeout_msg);
        let combined = collected_lines.join("\n");
        tokio::fs::write(&output_path, &combined).await?;
        let size_bytes = combined.len() as u64;
        let size_lines = collected_lines.len();
        // child is dropped here, kill_on_drop will kill it
        Ok((output_filename, -1, size_bytes, size_lines))
    } else {
        stdout_task
            .await
            .map_err(|e| anyhow!("stdout reader panicked: {e}"))?;
        stderr_task
            .await
            .map_err(|e| anyhow!("stderr reader panicked: {e}"))?;
        let status = child.wait().await?;
        let exit_code = status.code().unwrap_or(-1);
        let combined = collected_lines.join("\n");
        tokio::fs::write(&output_path, &combined).await?;
        let size_bytes = combined.len() as u64;
        let size_lines = collected_lines.len();
        Ok((output_filename, exit_code, size_bytes, size_lines))
    }
}

/// Read captured output, optionally filtering to a line range.
pub async fn read_output(
    mirror_root: &Path,
    filename: &str,
    line_start: Option<usize>,
    line_end: Option<usize>,
) -> anyhow::Result<String> {
    let file_path = Path::new(filename);
    if file_path.is_absolute() {
        bail!("filename must be a relative path");
    }

    reject_path_traversal(filename, "filename")?;
    let full_path = mirror_root.join(filename);
    if !full_path.starts_with(mirror_root) {
        bail!("filename must not escape mirror root");
    }

    let content = tokio::fs::read_to_string(&full_path)
        .await
        .map_err(|_| anyhow!("Output file not found: {filename}"))?;

    match (line_start, line_end) {
        (None, None) => Ok(content),
        (start, end) => {
            let start = start.unwrap_or(1);
            let end = end.unwrap_or(usize::MAX);
            let lines: Vec<&str> = content
                .lines()
                .enumerate()
                .filter(|(i, _)| {
                    let line_num = i + 1; // 1-indexed
                    line_num >= start && line_num <= end
                })
                .map(|(_, line)| line)
                .collect();
            Ok(lines.join("\n"))
        }
    }
}
