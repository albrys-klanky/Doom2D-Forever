mod config;
mod enet_filter;
mod protocol;
mod session;
mod ssrf;
mod webtransport;

use crate::config::BridgeConfig;
use crate::session::{run_session, BridgeState, InboundMsg, OutboundMsg};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Semaphore};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

const WS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const WS_MAX_MESSAGE_SIZE: usize = 16 * 1024;
const WS_MAX_FRAME_SIZE: usize = 16 * 1024;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

async fn handle_ws_client(
    stream: TcpStream,
    peer_addr: SocketAddr,
    state: Arc<BridgeState>,
    _permit: tokio::sync::OwnedSemaphorePermit,
) {
    let _ = stream.set_nodelay(true);
    let mut ws_cfg = WebSocketConfig::default();
    ws_cfg.max_message_size = Some(WS_MAX_MESSAGE_SIZE);
    ws_cfg.max_frame_size = Some(WS_MAX_FRAME_SIZE);

    let ws = match tokio::time::timeout(
        WS_HANDSHAKE_TIMEOUT,
        tokio_tungstenite::accept_async_with_config(stream, Some(ws_cfg)),
    )
    .await
    {
        Ok(Ok(ws)) => ws,
        Ok(Err(e)) => {
            warn!(peer = %peer_addr, error = %e, "WebSocket handshake failed");
            return;
        }
        Err(_) => {
            warn!(peer = %peer_addr, "WebSocket handshake timed out");
            return;
        }
    };

    let (mut ws_sink, mut ws_stream) = ws.split();
    let (in_tx, in_rx) = mpsc::channel::<InboundMsg>(256);
    let (out_tx, mut out_rx) = mpsc::channel::<OutboundMsg>(256);

    let reader = tokio::spawn(async move {
        while let Some(item) = ws_stream.next().await {
            match item {
                Ok(Message::Text(txt)) => {
                    if in_tx.send(InboundMsg::ControlText(txt.to_string())).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Binary(bin)) => {
                    let _ = in_tx.try_send(InboundMsg::Datagram(bin.to_vec()));
                }
                Ok(Message::Close(_)) => break,
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Frame(_)) => {}
                Err(_) => break,
            }
        }
    });

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let ws_msg = match msg {
                OutboundMsg::Control(ctrl) => match serde_json::to_string(&ctrl) {
                    Ok(json) => Message::Text(json.into()),
                    Err(_) => continue,
                },
                OutboundMsg::Datagram(bytes) => Message::Binary(bytes.into()),
            };
            if ws_sink.send(ws_msg).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });

    run_session(state, "websocket", peer_addr, in_rx, out_tx).await;
    reader.abort();
    writer.abort();
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cfg = BridgeConfig::parse();
    let ws_addr = cfg.ws_listen;
    let wt_addr = cfg.wt_listen;
    let max_sessions = cfg.max_sessions.max(1);

    if cfg.allow_private {
        warn!("--allow-private is ENABLED: loopback/RFC1918 targets are permitted (use only for local dev/LAN!)");
    }
    if cfg.auth_token.as_deref().is_some_and(|t| !t.is_empty()) {
        info!("bridge token authentication is ENABLED");
    }

    let local_targets = match crate::ssrf::parse_local_targets(&cfg) {
        Ok(targets) => {
            if !targets.is_empty() {
                info!(
                    count = targets.len(),
                    "configured explicit loopback aliases for co-located game servers"
                );
            }
            targets
        }
        Err(e) => {
            error!(error = %e, "invalid --local-target configuration");
            std::process::exit(1);
        }
    };

    let state = Arc::new(BridgeState::new(cfg, local_targets));
    let session_sem = Arc::new(Semaphore::new(max_sessions));

    #[cfg(feature = "webtransport")]
    if let Some(wt_listen) = wt_addr {
        let wt_state = Arc::clone(&state);
        let wt_sem = Arc::clone(&session_sem);
        tokio::spawn(async move {
            if let Err(e) = webtransport::serve_webtransport(wt_listen, wt_state, wt_sem).await {
                error!(error = %e, "WebTransport server stopped");
            }
        });
    }

    #[cfg(not(feature = "webtransport"))]
    if wt_addr.is_some() {
        warn!("--wt-listen ignored: compiled without 'webtransport' feature");
    }

    let listener = match TcpListener::bind(ws_addr).await {
        Ok(l) => l,
        Err(e) => {
            error!(addr = %ws_addr, error = %e, "failed to bind WebSocket listener");
            std::process::exit(1);
        }
    };

    info!(
        ws_listen = %ws_addr,
        tunnel_ports = format!("{}-{}", state.cfg.tunnel_port_start, state.cfg.tunnel_port_end),
        max_sessions,
        "Doom 2D Forever Hybrid Bridge ready"
    );

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                info!("received Ctrl+C, shutting down d2df-bridge");
                break;
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer_addr)) => {
                        match Arc::clone(&session_sem).try_acquire_owned() {
                            Ok(permit) => {
                                let st = Arc::clone(&state);
                                tokio::spawn(handle_ws_client(stream, peer_addr, st, permit));
                            }
                            Err(_) => {
                                warn!(peer = %peer_addr, "rejected WebSocket client: max_sessions reached");
                                drop(stream);
                            }
                        }
                    }
                    Err(e) => {
                        warn!(error = %e, "TCP accept error");
                    }
                }
            }
        }
    }
}
