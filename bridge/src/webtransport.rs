#[cfg(feature = "webtransport")]
use crate::protocol::MAX_CONTROL_JSON_LEN;
#[cfg(feature = "webtransport")]
use crate::session::{run_session, BridgeState, InboundMsg, OutboundMsg};
#[cfg(feature = "webtransport")]
use std::net::SocketAddr;
#[cfg(feature = "webtransport")]
use std::sync::Arc;
#[cfg(feature = "webtransport")]
use std::time::Duration;
#[cfg(feature = "webtransport")]
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
#[cfg(feature = "webtransport")]
use tokio::sync::{mpsc, Semaphore};
#[cfg(feature = "webtransport")]
use tracing::{error, info, warn};
#[cfg(feature = "webtransport")]
use wtransport::{Endpoint, Identity, ServerConfig};

#[cfg(feature = "webtransport")]
const WT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[cfg(feature = "webtransport")]
pub async fn serve_webtransport(
    listen_addr: SocketAddr,
    state: Arc<BridgeState>,
    session_sem: Arc<Semaphore>,
) -> Result<(), String> {
    let identity = match (&state.cfg.wt_cert, &state.cfg.wt_key) {
        (Some(cert), Some(key)) => Identity::load_pemfiles(cert, key)
            .await
            .map_err(|e| format!("failed to load WebTransport PEM cert/key: {}", e))?,
        _ => {
            let id = Identity::self_signed(["localhost", "127.0.0.1"])
                .map_err(|e| format!("failed to generate self-signed WebTransport cert: {}", e))?;
            let hash = id.certificate_chain().as_slice()[0].hash();
            let hex_hash = hash
                .as_ref()
                .iter()
                .map(|b| format!("{:02x}", b))
                .collect::<String>();
            info!(
                cert_sha256_hex = %hex_hash,
                "WebTransport using generated self-signed dev certificate (pass this SHA-256 hex in browser UI for localhost testing)"
            );
            id
        }
    };

    let wt_config = ServerConfig::builder()
        .with_bind_address(listen_addr)
        .with_identity(identity)
        .build();

    let server = Endpoint::server(wt_config)
        .map_err(|e| format!("failed to bind WebTransport endpoint on {}: {}", listen_addr, e))?;

    info!(addr = %listen_addr, "HTTP/3 WebTransport (UDP/QUIC) listener ready");

    loop {
        let incoming = server.accept().await;
        let state = Arc::clone(&state);
        let sem = Arc::clone(&session_sem);

        tokio::spawn(async move {
            let Ok(permit) = sem.try_acquire_owned() else {
                warn!("WebTransport connection rejected: max_sessions reached");
                return;
            };

            let req = match tokio::time::timeout(WT_HANDSHAKE_TIMEOUT, incoming).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    warn!(error = %e, "WebTransport handshake failed");
                    return;
                }
                Err(_) => {
                    warn!("WebTransport handshake timed out");
                    return;
                }
            };

            let connection = match tokio::time::timeout(WT_HANDSHAKE_TIMEOUT, req.accept()).await {
                Ok(Ok(c)) => Arc::new(c),
                Ok(Err(e)) => {
                    warn!(error = %e, "WebTransport accept failed");
                    return;
                }
                Err(_) => {
                    warn!("WebTransport session accept timed out");
                    return;
                }
            };

            let peer_addr = connection.remote_address();
            let (in_tx, in_rx) = mpsc::channel::<InboundMsg>(256);
            let (out_tx, mut out_rx) = mpsc::channel::<OutboundMsg>(256);

            let bi_stream =
                match tokio::time::timeout(WT_HANDSHAKE_TIMEOUT, connection.accept_bi()).await {
                    Ok(Ok(pair)) => pair,
                    Ok(Err(e)) => {
                        warn!(peer = %peer_addr, error = %e, "WebTransport control stream failed");
                        return;
                    }
                    Err(_) => {
                        warn!(peer = %peer_addr, "WebTransport control stream accept timed out");
                        return;
                    }
                };
            let (mut send_stream, recv_stream) = bi_stream;

            let in_tx_ctrl = in_tx.clone();
            let conn_ctrl = Arc::clone(&connection);
            let ctrl_reader = tokio::spawn(async move {
                let mut reader = BufReader::new(recv_stream);
                let mut line = String::new();
                let max_read = (MAX_CONTROL_JSON_LEN + 2) as u64;
                loop {
                    line.clear();
                    let bytes_read = match (&mut reader).take(max_read).read_line(&mut line).await {
                        Ok(0) => break,
                        Ok(n) => n,
                        Err(_) => break,
                    };
                    let has_newline = line.ends_with('\n');
                    let trimmed = line.trim();
                    if trimmed.len() > MAX_CONTROL_JSON_LEN
                        || (!has_newline && bytes_read as u64 >= max_read)
                    {
                        warn!(
                            peer = %peer_addr,
                            bytes_read,
                            "WebTransport control line exceeds maximum allowed length; closing session"
                        );
                        conn_ctrl.close(0u32.into(), b"control_too_large");
                        break;
                    }
                    if !trimmed.is_empty()
                        && in_tx_ctrl
                            .send(InboundMsg::ControlText(trimmed.to_string()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
            });

            let conn_rx = Arc::clone(&connection);
            let in_tx_dg = in_tx.clone();
            let dg_reader = tokio::spawn(async move {
                loop {
                    match conn_rx.receive_datagram().await {
                        Ok(dg) => {
                            let _ = in_tx_dg.try_send(InboundMsg::Datagram(dg.payload().to_vec()));
                        }
                        Err(_) => break,
                    }
                }
            });

            let conn_tx = Arc::clone(&connection);
            let writer = tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    match msg {
                        OutboundMsg::Control(ctrl) => {
                            if let Ok(mut json) = serde_json::to_string(&ctrl) {
                                json.push('\n');
                                if send_stream.write_all(json.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                        }
                        OutboundMsg::Datagram(bytes) => {
                            if let Err(e) = conn_tx.send_datagram(bytes) {
                                error!(error = %e, "WebTransport send_datagram error");
                            }
                        }
                    }
                }
            });

            drop(in_tx);
            run_session(state, "webtransport", peer_addr, in_rx, out_tx).await;

            ctrl_reader.abort();
            dg_reader.abort();
            writer.abort();
            drop(permit);
        });
    }
}
