use crate::sync::{self, Events, Identity, OnlinePeer, PeerInfo, Service};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex;

#[derive(Default)]
pub struct SyncState(Mutex<Option<Service>>);

struct TauriEvents(AppHandle);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PayloadEvent {
    peer_id: String,
    peer_name: String,
    payload: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorEvent {
    peer_id: String,
    reason: String,
}

impl Events for TauriEvents {
    fn payload(&self, peer: &PeerInfo, data: Vec<u8>) {
        let Ok(payload) = String::from_utf8(data) else { return };
        let _ = self.0.emit("sync://payload", PayloadEvent { peer_id: peer.id.clone(), peer_name: peer.name.clone(), payload });
    }
    fn paired(&self, peer: &PeerInfo) {
        let _ = self.0.emit("sync://paired", peer.clone());
    }
    fn pair_failed(&self, reason: &str) {
        let _ = self.0.emit("sync://pair-failed", reason.to_string());
    }
    fn online(&self, peers: Vec<OnlinePeer>) {
        let _ = self.0.emit("sync://online", peers);
    }
    fn error(&self, peer: &str, reason: &str) {
        let _ = self.0.emit("sync://error", ErrorEvent { peer_id: peer.to_string(), reason: reason.to_string() });
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyPair {
    private_key: String,
    public_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityArg {
    id: String,
    name: String,
    private_key: String,
}

fn identity(arg: IdentityArg) -> Result<Identity, String> {
    let private_key = sync::unb64(&arg.private_key)?;
    if private_key.len() != 32 || arg.id.is_empty() || arg.id.len() > 64 {
        return Err("identidade de sincronização inválida".into());
    }
    Ok(Identity { id: arg.id, name: arg.name.chars().take(64).collect(), private_key })
}

fn b64(data: &[u8]) -> String {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    BASE64.encode(data)
}

#[tauri::command]
pub fn sync_keygen() -> Result<KeyPair, String> {
    let (private_key, public_key) = sync::generate_keypair()?;
    Ok(KeyPair { private_key: b64(&private_key), public_key: b64(&public_key) })
}

#[tauri::command]
pub fn sync_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|n| n.trim().to_string()).filter(|n| !n.is_empty()))
        .unwrap_or_else(|| if cfg!(target_os = "android") { "Android".into() } else { "LockPin".into() })
}

#[tauri::command]
pub async fn sync_start(app: AppHandle, state: State<'_, SyncState>, identity_arg: IdentityArg, peers: Vec<PeerInfo>) -> Result<u16, String> {
    let me = identity(identity_arg)?;
    let mut guard = state.0.lock().await;
    if let Some(old) = guard.take() {
        old.stop();
    }
    let service = sync::start(me, peers, Arc::new(TauriEvents(app)), true).await?;
    let port = service.shared.port;
    *guard = Some(service);
    Ok(port)
}

#[tauri::command]
pub async fn sync_stop(state: State<'_, SyncState>) -> Result<(), String> {
    if let Some(service) = state.0.lock().await.take() {
        service.stop();
    }
    Ok(())
}

async fn with_service<T>(state: &State<'_, SyncState>, f: impl AsyncFnOnce(&Service) -> Result<T, String>) -> Result<T, String> {
    let guard = state.0.lock().await;
    let service = guard.as_ref().ok_or("sincronização desligada")?;
    f(service).await
}

#[tauri::command]
pub async fn sync_set_payload(state: State<'_, SyncState>, payload: String) -> Result<(), String> {
    with_service(&state, async |s| {
        *s.shared.payload.write().await = payload.into_bytes();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_set_peers(state: State<'_, SyncState>, peers: Vec<PeerInfo>) -> Result<(), String> {
    with_service(&state, async |s| {
        *s.shared.peers.write().await = peers;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_now(state: State<'_, SyncState>) -> Result<(), String> {
    with_service(&state, async |s| {
        s.shared.kick.send_modify(|n| *n = n.wrapping_add(1));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_pair_offer(state: State<'_, SyncState>) -> Result<String, String> {
    with_service(&state, async |s| Ok(sync::offer_pairing(&s.shared).await)).await
}

#[tauri::command]
pub async fn sync_pair_cancel(state: State<'_, SyncState>) -> Result<(), String> {
    with_service(&state, async |s| {
        *s.shared.offer.lock().await = None;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_pair_join(state: State<'_, SyncState>, code: String) -> Result<PeerInfo, String> {
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err("o código tem 6 dígitos".into());
    }
    let (addr, me) = with_service(&state, async |s| {
        let addr = sync::pairing_target(&s.shared).await.ok_or("nenhum aparelho mostrando código na rede")?;
        Ok((addr, s.shared.me.read().await.clone()))
    })
    .await?;
    sync::pair_initiate(addr, &code, &me).await
}
