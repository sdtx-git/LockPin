use serde::{Deserialize, Serialize};
use snow::{Builder, HandshakeState, TransportState};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{watch, Mutex, RwLock};

const PAIR_PATTERN: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
const SYNC_PATTERN: &str = "Noise_KK_25519_ChaChaPoly_SHA256";
const PROLOGUE: &[u8] = b"lockpin-sync-v1";
const MODE_PAIR: u8 = b'P';
const MODE_SYNC: u8 = b'S';
const NOISE_MAX: usize = 65535;
const CHUNK: usize = NOISE_MAX - 16;
const MAX_PAYLOAD: usize = 64 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(20);
pub const MULTICAST: Ipv4Addr = Ipv4Addr::new(239, 255, 76, 80);
pub const DISCOVERY_PORT: u16 = 53780;
const ANNOUNCE_EVERY: Duration = Duration::from_secs(4);
const PEER_TTL: Duration = Duration::from_secs(15);
const SYNC_EVERY: Duration = Duration::from_secs(20);
const PAIR_TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub public_key: String,
}

#[derive(Clone)]
pub struct Identity {
    pub id: String,
    pub name: String,
    pub private_key: Vec<u8>,
}

pub fn generate_keypair() -> Result<(Vec<u8>, Vec<u8>), String> {
    let kp = Builder::new(SYNC_PATTERN.parse().map_err(err)?)
        .generate_keypair()
        .map_err(err)?;
    Ok((kp.private, kp.public))
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn b64(data: &[u8]) -> String {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    BASE64.encode(data)
}

pub fn unb64(text: &str) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    BASE64.decode(text).map_err(err)
}

async fn timed<T, F: std::future::Future<Output = Result<T, String>>>(f: F) -> Result<T, String> {
    tokio::time::timeout(IO_TIMEOUT, f).await.map_err(|_| "tempo esgotado".to_string())?
}

async fn write_raw(stream: &mut TcpStream, data: &[u8]) -> Result<(), String> {
    if data.len() > NOISE_MAX {
        return Err("mensagem grande demais".into());
    }
    stream.write_all(&(data.len() as u16).to_be_bytes()).await.map_err(err)?;
    stream.write_all(data).await.map_err(err)
}

async fn read_raw(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut len = [0u8; 2];
    stream.read_exact(&mut len).await.map_err(err)?;
    let mut buf = vec![0u8; u16::from_be_bytes(len) as usize];
    stream.read_exact(&mut buf).await.map_err(err)?;
    Ok(buf)
}

async fn hs_write(stream: &mut TcpStream, hs: &mut HandshakeState, payload: &[u8]) -> Result<(), String> {
    let mut buf = vec![0u8; NOISE_MAX];
    let n = hs.write_message(payload, &mut buf).map_err(err)?;
    write_raw(stream, &buf[..n]).await
}

async fn hs_read(stream: &mut TcpStream, hs: &mut HandshakeState) -> Result<Vec<u8>, String> {
    let msg = read_raw(stream).await?;
    let mut buf = vec![0u8; NOISE_MAX];
    let n = hs.read_message(&msg, &mut buf).map_err(|_| "falha na autenticação do aparelho".to_string())?;
    Ok(buf[..n].to_vec())
}

async fn send(stream: &mut TcpStream, t: &mut TransportState, data: &[u8]) -> Result<(), String> {
    if data.len() > MAX_PAYLOAD {
        return Err("dados grandes demais".into());
    }
    let mut buf = vec![0u8; NOISE_MAX];
    let n = t.write_message(&(data.len() as u32).to_be_bytes(), &mut buf).map_err(err)?;
    write_raw(stream, &buf[..n]).await?;
    for chunk in data.chunks(CHUNK) {
        let n = t.write_message(chunk, &mut buf).map_err(err)?;
        write_raw(stream, &buf[..n]).await?;
    }
    Ok(())
}

async fn recv(stream: &mut TcpStream, t: &mut TransportState) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; NOISE_MAX];
    let head = read_raw(stream).await?;
    let n = t.read_message(&head, &mut buf).map_err(err)?;
    if n != 4 {
        return Err("cabeçalho inválido".into());
    }
    let total = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    if total > MAX_PAYLOAD {
        return Err("dados grandes demais".into());
    }
    let mut out = Vec::with_capacity(total);
    while out.len() < total {
        let msg = read_raw(stream).await?;
        let n = t.read_message(&msg, &mut buf).map_err(err)?;
        out.extend_from_slice(&buf[..n]);
    }
    if out.len() != total {
        return Err("tamanho inconsistente".into());
    }
    Ok(out)
}

fn pake_start(code: &str) -> (spake2::Spake2<spake2::Ed25519Group>, Vec<u8>) {
    spake2::Spake2::<spake2::Ed25519Group>::start_symmetric(
        &spake2::Password::new(code.as_bytes()),
        &spake2::Identity::new(b"lockpin-pair-v1"),
    )
}

async fn pake(stream: &mut TcpStream, code: &str) -> Result<[u8; 32], String> {
    let (state, msg) = pake_start(code);
    write_raw(stream, &msg).await?;
    let theirs = read_raw(stream).await?;
    let key = state.finish(&theirs).map_err(|_| "código de pareamento inválido".to_string())?;
    key.try_into().map_err(|_| "chave de pareamento inválida".to_string())
}

fn pair_builder<'a>(me: &'a Identity, psk: &'a [u8; 32]) -> Result<Builder<'a>, String> {
    Ok(Builder::new(PAIR_PATTERN.parse().map_err(err)?)
        .local_private_key(&me.private_key)
        .map_err(err)?
        .prologue(PROLOGUE)
        .map_err(err)?
        .psk(3, psk)
        .map_err(err)?)
}

#[derive(Serialize, Deserialize)]
struct Hello {
    id: String,
    name: String,
}

fn hello(me: &Identity) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&Hello { id: me.id.clone(), name: me.name.clone() }).map_err(err)
}

fn peer_from(hs: &HandshakeState, hello: &[u8]) -> Result<PeerInfo, String> {
    let h: Hello = serde_json::from_slice(hello).map_err(err)?;
    let key = hs.get_remote_static().ok_or("aparelho sem chave")?;
    Ok(PeerInfo { id: h.id, name: h.name, public_key: b64(key) })
}

pub async fn pair_initiate(addr: SocketAddr, code: &str, me: &Identity) -> Result<PeerInfo, String> {
    timed(async {
        let mut stream = TcpStream::connect(addr).await.map_err(err)?;
        stream.write_all(&[MODE_PAIR]).await.map_err(err)?;
        let key = pake(&mut stream, code).await?;
        let mut hs = pair_builder(me, &key)?.build_initiator().map_err(err)?;
        hs_write(&mut stream, &mut hs, &[]).await?;
        hs_read(&mut stream, &mut hs).await?;
        hs_write(&mut stream, &mut hs, &hello(me)?).await?;
        let mut t = hs.into_transport_mode().map_err(err)?;
        let theirs = recv(&mut stream, &mut t).await?;
        let h: Hello = serde_json::from_slice(&theirs).map_err(err)?;
        let key = t.get_remote_static().ok_or("aparelho sem chave")?;
        Ok(PeerInfo { id: h.id, name: h.name, public_key: b64(key) })
    })
    .await
}

async fn pair_respond(stream: &mut TcpStream, code: &str, me: &Identity) -> Result<PeerInfo, String> {
    timed(async {
        let key = pake(stream, code).await?;
        let mut hs = pair_builder(me, &key)?.build_responder().map_err(err)?;
        hs_read(stream, &mut hs).await?;
        hs_write(stream, &mut hs, &[]).await?;
        let theirs = hs_read(stream, &mut hs).await?;
        let peer = peer_from(&hs, &theirs)?;
        let mut t = hs.into_transport_mode().map_err(err)?;
        send(stream, &mut t, &hello(me)?).await?;
        Ok(peer)
    })
    .await
}

fn sync_builder<'a>(me: &'a Identity, remote: &'a [u8]) -> Result<Builder<'a>, String> {
    Ok(Builder::new(SYNC_PATTERN.parse().map_err(err)?)
        .local_private_key(&me.private_key)
        .map_err(err)?
        .remote_public_key(remote)
        .map_err(err)?
        .prologue(PROLOGUE)
        .map_err(err)?)
}

pub async fn sync_initiate(addr: SocketAddr, me: &Identity, peer: &PeerInfo, payload: &[u8]) -> Result<Vec<u8>, String> {
    let remote = unb64(&peer.public_key)?;
    timed(async {
        let mut stream = TcpStream::connect(addr).await.map_err(err)?;
        stream.write_all(&[MODE_SYNC]).await.map_err(err)?;
        let mut hs = sync_builder(me, &remote)?.build_initiator().map_err(err)?;
        hs_write(&mut stream, &mut hs, me.id.as_bytes()).await?;
        hs_read(&mut stream, &mut hs).await?;
        let mut t = hs.into_transport_mode().map_err(err)?;
        send(&mut stream, &mut t, payload).await?;
        recv(&mut stream, &mut t).await
    })
    .await
}

async fn sync_respond(stream: &mut TcpStream, me: &Identity, peers: &[PeerInfo], payload: &[u8]) -> Result<(PeerInfo, Vec<u8>), String> {
    timed(async {
        let first = read_raw(stream).await?;
        let mut probe_buf = vec![0u8; NOISE_MAX];
        for peer in peers {
            let remote = unb64(&peer.public_key)?;
            let mut hs = sync_builder(me, &remote)?.build_responder().map_err(err)?;
            if hs.read_message(&first, &mut probe_buf).is_err() {
                continue;
            }
            hs_write(stream, &mut hs, &[]).await?;
            let mut t = hs.into_transport_mode().map_err(err)?;
            let theirs = recv(stream, &mut t).await?;
            send(stream, &mut t, payload).await?;
            return Ok((peer.clone(), theirs));
        }
        Err("aparelho não pareado".into())
    })
    .await
}

pub struct PairOffer {
    pub code: String,
    pub expires: Instant,
}

pub fn new_code() -> String {
    use rand::Rng;
    format!("{:06}", rand::rng().random_range(0..1_000_000u32))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePeer {
    pub id: String,
    pub address: String,
    pub pairing: bool,
}

#[derive(Serialize, Deserialize)]
struct Announce {
    app: String,
    v: u8,
    id: String,
    port: u16,
    pair: bool,
}

pub trait Events: Send + Sync + 'static {
    fn payload(&self, peer: &PeerInfo, data: Vec<u8>);
    fn paired(&self, peer: &PeerInfo);
    fn pair_failed(&self, reason: &str);
    fn online(&self, peers: Vec<OnlinePeer>);
    fn error(&self, peer: &str, reason: &str);
}

pub struct Shared {
    pub me: RwLock<Identity>,
    pub peers: RwLock<Vec<PeerInfo>>,
    pub payload: RwLock<Vec<u8>>,
    pub offer: Mutex<Option<PairOffer>>,
    pub online: Mutex<HashMap<String, (SocketAddr, bool, Instant)>>,
    pub port: u16,
    pub kick: watch::Sender<u64>,
}

pub struct Service {
    pub shared: Arc<Shared>,
    stop: watch::Sender<bool>,
}

impl Service {
    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }
}

pub async fn start<E: Events>(me: Identity, peers: Vec<PeerInfo>, events: Arc<E>, discovery: bool) -> Result<Service, String> {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)).await.map_err(err)?;
    let port = listener.local_addr().map_err(err)?.port();
    let (stop, stop_rx) = watch::channel(false);
    let (kick, kick_rx) = watch::channel(0u64);
    let shared = Arc::new(Shared {
        me: RwLock::new(me),
        peers: RwLock::new(peers),
        payload: RwLock::new(Vec::new()),
        offer: Mutex::new(None),
        online: Mutex::new(HashMap::new()),
        port,
        kick,
    });
    tokio::spawn(accept_loop(listener, shared.clone(), events.clone(), stop_rx.clone()));
    if discovery {
        tokio::spawn(discovery_loop(shared.clone(), events.clone(), stop_rx.clone()));
        tokio::spawn(sync_loop(shared.clone(), events.clone(), stop_rx, kick_rx));
    }
    Ok(Service { shared, stop })
}

async fn accept_loop<E: Events>(listener: TcpListener, shared: Arc<Shared>, events: Arc<E>, mut stop: watch::Receiver<bool>) {
    loop {
        let accepted = tokio::select! {
            r = listener.accept() => r,
            _ = stop.changed() => return,
        };
        let Ok((stream, _)) = accepted else { continue };
        let shared = shared.clone();
        let events = events.clone();
        tokio::spawn(async move { handle(stream, shared, events).await });
    }
}

async fn handle<E: Events>(mut stream: TcpStream, shared: Arc<Shared>, events: Arc<E>) {
    let mut mode = [0u8; 1];
    if stream.read_exact(&mut mode).await.is_err() {
        return;
    }
    let me = shared.me.read().await.clone();
    match mode[0] {
        MODE_PAIR => {
            let code = {
                let mut offer = shared.offer.lock().await;
                match offer.take() {
                    Some(o) if o.expires > Instant::now() => o.code,
                    _ => return,
                }
            };
            match pair_respond(&mut stream, &code, &me).await {
                Ok(peer) => events.paired(&peer),
                Err(e) => events.pair_failed(&e),
            }
        }
        MODE_SYNC => {
            let peers = shared.peers.read().await.clone();
            let payload = shared.payload.read().await.clone();
            if payload.is_empty() {
                return;
            }
            match sync_respond(&mut stream, &me, &peers, &payload).await {
                Ok((peer, data)) => events.payload(&peer, data),
                Err(e) => events.error("", &e),
            }
        }
        _ => {}
    }
}

async fn discovery_loop<E: Events>(shared: Arc<Shared>, events: Arc<E>, mut stop: watch::Receiver<bool>) {
    let socket = match bind_discovery() {
        Ok(s) => s,
        Err(e) => {
            events.error("", &format!("descoberta indisponível: {e}"));
            return;
        }
    };
    let target = SocketAddr::V4(SocketAddrV4::new(MULTICAST, DISCOVERY_PORT));
    let mut tick = tokio::time::interval(ANNOUNCE_EVERY);
    let mut buf = vec![0u8; 1024];
    let mut last: Vec<String> = Vec::new();
    loop {
        tokio::select! {
            _ = stop.changed() => return,
            _ = tick.tick() => {
                let pair = shared.offer.lock().await.as_ref().is_some_and(|o| o.expires > Instant::now());
                let id = shared.me.read().await.id.clone();
                let msg = Announce { app: "lockpin".into(), v: 1, id, port: shared.port, pair };
                if let Ok(data) = serde_json::to_vec(&msg) {
                    let _ = socket.send_to(&data, target).await;
                }
                let now = Instant::now();
                let mut online = shared.online.lock().await;
                online.retain(|_, (_, _, seen)| now.duration_since(*seen) < PEER_TTL);
                let mut list: Vec<OnlinePeer> = online
                    .iter()
                    .map(|(id, (addr, pairing, _))| OnlinePeer { id: id.clone(), address: addr.to_string(), pairing: *pairing })
                    .collect();
                list.sort_by(|a, b| a.id.cmp(&b.id));
                let key: Vec<String> = list.iter().map(|p| format!("{}{}{}", p.id, p.address, p.pairing)).collect();
                if key != last {
                    last = key;
                    events.online(list);
                }
            }
            r = socket.recv_from(&mut buf) => {
                let Ok((n, from)) = r else { continue };
                let Ok(a) = serde_json::from_slice::<Announce>(&buf[..n]) else { continue };
                if a.app != "lockpin" || a.v != 1 || a.id.len() > 64 {
                    continue;
                }
                if a.id == shared.me.read().await.id {
                    continue;
                }
                let addr = SocketAddr::new(from.ip(), a.port);
                shared.online.lock().await.insert(a.id, (addr, a.pair, Instant::now()));
            }
        }
    }
}

fn bind_discovery() -> Result<UdpSocket, String> {
    let socket = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP)).map_err(err)?;
    socket.set_reuse_address(true).map_err(err)?;
    #[cfg(all(unix, not(target_os = "android")))]
    socket.set_reuse_port(true).map_err(err)?;
    socket.bind(&SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), DISCOVERY_PORT).into()).map_err(err)?;
    socket.join_multicast_v4(&MULTICAST, &Ipv4Addr::UNSPECIFIED).map_err(err)?;
    socket.set_multicast_loop_v4(true).map_err(err)?;
    socket.set_nonblocking(true).map_err(err)?;
    UdpSocket::from_std(socket.into()).map_err(err)
}

async fn sync_loop<E: Events>(shared: Arc<Shared>, events: Arc<E>, mut stop: watch::Receiver<bool>, mut kick: watch::Receiver<u64>) {
    let mut tick = tokio::time::interval(SYNC_EVERY);
    loop {
        let forced = tokio::select! {
            _ = stop.changed() => return,
            _ = tick.tick() => false,
            _ = kick.changed() => true,
        };
        sync_round(&shared, events.as_ref(), forced).await;
    }
}

pub async fn sync_round<E: Events>(shared: &Shared, events: &E, forced: bool) {
    let me = shared.me.read().await.clone();
    let payload = shared.payload.read().await.clone();
    if payload.is_empty() {
        return;
    }
    let peers = shared.peers.read().await.clone();
    let online = shared.online.lock().await.clone();
    for peer in peers {
        if !forced && me.id >= peer.id {
            continue;
        }
        let Some((addr, _, _)) = online.get(&peer.id) else { continue };
        match sync_initiate(*addr, &me, &peer, &payload).await {
            Ok(data) => events.payload(&peer, data),
            Err(e) => events.error(&peer.id, &e),
        }
    }
}

pub async fn offer_pairing(shared: &Shared) -> String {
    let code = new_code();
    *shared.offer.lock().await = Some(PairOffer { code: code.clone(), expires: Instant::now() + PAIR_TTL });
    code
}

pub async fn pairing_target(shared: &Shared) -> Option<SocketAddr> {
    shared
        .online
        .lock()
        .await
        .values()
        .filter(|(_, pairing, _)| *pairing)
        .map(|(addr, _, _)| *addr)
        .next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Log {
        payloads: std::sync::Mutex<Vec<(String, Vec<u8>)>>,
        paired: std::sync::Mutex<Vec<PeerInfo>>,
        failures: std::sync::Mutex<Vec<String>>,
    }

    impl Events for Log {
        fn payload(&self, peer: &PeerInfo, data: Vec<u8>) {
            self.payloads.lock().unwrap().push((peer.id.clone(), data));
        }
        fn paired(&self, peer: &PeerInfo) {
            self.paired.lock().unwrap().push(peer.clone());
        }
        fn pair_failed(&self, reason: &str) {
            self.failures.lock().unwrap().push(reason.to_string());
        }
        fn online(&self, _: Vec<OnlinePeer>) {}
        fn error(&self, _: &str, reason: &str) {
            self.failures.lock().unwrap().push(reason.to_string());
        }
    }

    fn identity(id: &str) -> (Identity, PeerInfo) {
        let (private_key, public_key) = generate_keypair().unwrap();
        let me = Identity { id: id.into(), name: format!("Aparelho {id}"), private_key };
        let info = PeerInfo { id: me.id.clone(), name: me.name.clone(), public_key: b64(&public_key) };
        (me, info)
    }


    fn local(port: u16) -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    #[tokio::test]
    async fn pairing_with_the_right_code_exchanges_authenticated_keys() {
        let (a, ia) = identity("a");
        let (b, ib) = identity("b");
        let log = Arc::new(Log::default());
        let svc = start(a.clone(), vec![], log.clone(), false).await.unwrap();
        let code = offer_pairing(&svc.shared).await;
        let got = pair_initiate(local(svc.shared.port), &code, &b).await.unwrap();
        settle().await;
        assert_eq!(got, ia.clone());
        assert_eq!(log.paired.lock().unwrap().as_slice(), &[ib.clone()]);
        svc.stop();
    }

    #[tokio::test]
    async fn wrong_code_fails_and_consumes_the_offer() {
        let (a, _) = identity("a");
        let (b, _) = identity("b");
        let log = Arc::new(Log::default());
        let svc = start(a, vec![], log.clone(), false).await.unwrap();
        let code = offer_pairing(&svc.shared).await;
        let wrong = if code == "000000" { "000001" } else { "000000" };
        assert!(pair_initiate(local(svc.shared.port), wrong, &b).await.is_err());
        settle().await;
        assert!(log.paired.lock().unwrap().is_empty());
        assert!(pair_initiate(local(svc.shared.port), &code, &b).await.is_err());
        svc.stop();
    }

    #[tokio::test]
    async fn sync_exchanges_payloads_both_ways_including_large_ones() {
        let (a, ia) = identity("a");
        let (b, ib) = identity("b");
        let log = Arc::new(Log::default());
        let svc = start(a.clone(), vec![ib.clone()], log.clone(), false).await.unwrap();
        let big: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        *svc.shared.payload.write().await = big.clone();
        let got = sync_initiate(local(svc.shared.port), &b, &ia.clone(), b"estado de b").await.unwrap();
        settle().await;
        assert_eq!(got, big);
        assert_eq!(log.payloads.lock().unwrap().as_slice(), &[("b".to_string(), b"estado de b".to_vec())]);
        svc.stop();
    }

    #[tokio::test]
    async fn unknown_device_is_rejected() {
        let (a, ia) = identity("a");
        let (_, ib) = identity("b");
        let (intruder, _) = identity("x");
        let log = Arc::new(Log::default());
        let svc = start(a.clone(), vec![ib.clone()], log.clone(), false).await.unwrap();
        *svc.shared.payload.write().await = b"segredo".to_vec();
        assert!(sync_initiate(local(svc.shared.port), &intruder, &ia.clone(), b"x").await.is_err());
        settle().await;
        assert!(log.payloads.lock().unwrap().is_empty());
        svc.stop();
    }

    #[tokio::test]
    async fn impersonating_a_known_id_with_another_key_is_rejected() {
        let (a, ia) = identity("a");
        let (_, ib) = identity("b");
        let (fake_b, _) = identity("b");
        let log = Arc::new(Log::default());
        let svc = start(a.clone(), vec![ib.clone()], log.clone(), false).await.unwrap();
        *svc.shared.payload.write().await = b"segredo".to_vec();
        assert!(sync_initiate(local(svc.shared.port), &fake_b, &ia.clone(), b"x").await.is_err());
        settle().await;
        assert!(log.payloads.lock().unwrap().is_empty());
        svc.stop();
    }
}
