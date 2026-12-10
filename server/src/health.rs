//! `hideandseek-server --health`: a curl-free health probe for a `scratch`
//! image. Plain HTTP over a std socket — no TLS, no async runtime.

use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(3);

/// `GET /healthz` on the local server listening on `bind` (the value of
/// `BIND`). `Ok` only for a 200 response.
pub fn health_check(bind: &str) -> Result<(), String> {
    let addr = probe_addr(bind)?;
    let mut stream =
        TcpStream::connect_timeout(&addr, TIMEOUT).map_err(|e| format!("connect {addr}: {e}"))?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .and_then(|()| stream.set_write_timeout(Some(TIMEOUT)))
        .map_err(|e| format!("socket setup: {e}"))?;
    stream
        .write_all(
            format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .map_err(|e| format!("send: {e}"))?;

    // "HTTP/1.1 200"
    let mut head = [0u8; 12];
    stream
        .read_exact(&mut head)
        .map_err(|e| format!("receive: {e}"))?;
    if head.starts_with(b"HTTP/1.") && head.ends_with(b" 200") {
        Ok(())
    } else {
        Err(format!(
            "unexpected response {:?}",
            String::from_utf8_lossy(&head)
        ))
    }
}

/// Where to probe: the port from `bind`, on loopback when the server listens
/// on all interfaces (or on a host name), else on the configured address.
fn probe_addr(bind: &str) -> Result<SocketAddr, String> {
    if let Ok(addr) = bind.parse::<SocketAddr>() {
        let ip = match addr.ip() {
            ip if !ip.is_unspecified() => ip,
            IpAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(_) => IpAddr::V6(Ipv6Addr::LOCALHOST),
        };
        return Ok(SocketAddr::new(ip, addr.port()));
    }
    bind.rsplit_once(':')
        .and_then(|(_, port)| port.parse::<u16>().ok())
        .map(|port| SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
        .ok_or_else(|| format!("cannot find a port in BIND={bind:?}"))
}

#[cfg(test)]
mod tests {
    use super::probe_addr;

    #[test]
    fn probe_address_selection() {
        assert_eq!(
            probe_addr("0.0.0.0:8080").unwrap().to_string(),
            "127.0.0.1:8080"
        );
        assert_eq!(probe_addr("[::]:9000").unwrap().to_string(), "[::1]:9000");
        assert_eq!(
            probe_addr("192.168.1.5:81").unwrap().to_string(),
            "192.168.1.5:81"
        );
        assert_eq!(
            probe_addr("localhost:3000").unwrap().to_string(),
            "127.0.0.1:3000"
        );
        assert!(probe_addr("8080").is_err());
        assert!(probe_addr("host:port").is_err());
    }
}
