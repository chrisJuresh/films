//! A small HTTP server that mpv plays films from. Only programs on this PC can reach it, and
//! only a film's own address, which can't be guessed, gives anything.

use std::collections::BTreeMap;
use std::io;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};

use crate::film::{Film, Read};
use crate::lock;
use crate::source::{Source, Stop};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const LONGEST_REQUEST: u64 = 16 * 1024;

type Addresses = Arc<Mutex<BTreeMap<String, Arc<Film>>>>;

pub struct Server {
    origin: String,
    /// Path of each film being played.
    films: Addresses,
}

impl Server {
    pub async fn start() -> io::Result<Server> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let origin = format!("http://{}", listener.local_addr()?);
        let films = Addresses::default();
        let served = films.clone();
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((socket, _)) => {
                        let films = served.clone();
                        tokio::spawn(async move {
                            // An error means the player went away.
                            let _ = respond(socket, &films).await;
                        });
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        });
        Ok(Server { origin, films })
    }

    /// A new address for a film.
    pub fn add(&self, film: &Arc<Film>) -> io::Result<String> {
        let mut secret = [0; 16];
        getrandom::fill(&mut secret).map_err(io::Error::other)?;
        let secret: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
        let path = format!("/{secret}");
        lock(&self.films).insert(path.clone(), film.clone());
        Ok(format!("{}{path}", self.origin))
    }

    pub fn remove(&self, url: &str) {
        let path = url.strip_prefix(&self.origin).unwrap_or_default();
        lock(&self.films).remove(path);
    }
}

struct Request {
    method: String,
    path: String,
    range: Option<String>,
}

async fn read_request(from: impl AsyncRead + Unpin) -> io::Result<Option<Request>> {
    let mut lines = BufReader::new(from.take(LONGEST_REQUEST)).lines();
    let first = lines.next_line().await?.unwrap_or_default();
    let mut words = first.split(' ').map(str::to_string);
    let (Some(method), Some(path)) = (words.next(), words.next()) else {
        return Ok(None);
    };
    let mut range = None;
    while let Some(line) = lines.next_line().await? {
        if line.is_empty() {
            return Ok(Some(Request {
                method,
                path,
                range,
            }));
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_string());
            }
        }
    }
    Ok(None) // cut short, or far too long
}

/// The part of a file of `total` bytes a Range header asks for: None for all of it, as for
/// anything we don't understand, or Err if there is no such part.
fn parse_range(range: Option<&str>, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let parse = || {
        let (first, last) = range?.strip_prefix("bytes=")?.split_once('-')?;
        if first.is_empty() {
            let size = last.parse::<u64>().ok()?;
            return Some((
                total.saturating_sub(size),
                if size == 0 { 0 } else { total },
            ));
        }
        let first = first.parse::<u64>().ok()?;
        if last.is_empty() {
            return Some((first, total));
        }
        let last = last.parse::<u64>().ok()?;
        (first <= last).then(|| (first, last.saturating_add(1).min(total)))
    };
    match parse() {
        Some((start, end)) if start >= end => Err(()),
        range => Ok(range),
    }
}

async fn respond(socket: TcpStream, films: &Addresses) -> io::Result<()> {
    let (mut from, mut to) = socket.into_split();
    let request = tokio::time::timeout(REQUEST_TIMEOUT, read_request(&mut from)).await;
    let Some(request) = request?? else {
        return refuse(&mut to, "400 Bad Request", "").await;
    };
    let film = lock(films).get(&request.path).cloned();
    let Some(film) = film else {
        return refuse(&mut to, "404 Not Found", "").await;
    };
    if !["GET", "HEAD"].contains(&request.method.as_str()) {
        return refuse(&mut to, "405 Method Not Allowed", "Allow: GET, HEAD\r\n").await;
    }
    let total = film.total;
    let Ok(range) = parse_range(request.range.as_deref(), total) else {
        let size = format!("Content-Range: bytes */{total}\r\n");
        return refuse(&mut to, "416 Range Not Satisfiable", &size).await;
    };
    let (start, end) = range.unwrap_or((0, total));
    let (status, place) = match range {
        Some(_) => (
            "206 Partial Content",
            format!("Content-Range: bytes {start}-{}/{total}\r\n", end - 1),
        ),
        None => ("200 OK", String::new()),
    };
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{place}\
         Accept-Ranges: bytes\r\nConnection: close\r\n\r\n",
        film.kind,
        end - start
    );
    to.write_all(head.as_bytes()).await?;
    if request.method == "GET" {
        send(&film, start, end, from, &mut to).await?;
    }
    to.shutdown().await
}

async fn refuse(to: &mut OwnedWriteHalf, status: &str, header: &str) -> io::Result<()> {
    let head =
        format!("HTTP/1.1 {status}\r\n{header}Content-Length: 0\r\nConnection: close\r\n\r\n");
    to.write_all(head.as_bytes()).await?;
    to.shutdown().await
}

/// Send `start..end` of a film, each part as soon as it's here.
async fn send(
    film: &Arc<Film>,
    start: u64,
    end: u64,
    mut from: OwnedReadHalf,
    to: &mut OwnedWriteHalf,
) -> io::Result<()> {
    // Notices at once when the player closes the connection, also while there is nothing to send.
    let closed = async {
        let mut ignored = [0; 256];
        while from.read(&mut ignored).await.is_ok_and(|n| n > 0) {}
    };
    let sending = async {
        let mut reader = film.reader(start);
        let mut buffer = vec![0; 256 * 1024];
        let mut at = start;
        while at < end {
            let size = buffer.len().min((end - at) as usize);
            match reader.read(at, &mut buffer[..size]).await? {
                Read::Bytes(0) | Read::Over => return Err(io::ErrorKind::UnexpectedEof.into()),
                Read::Bytes(n) => {
                    to.write_all(&buffer[..n]).await?;
                    at += n as u64;
                }
                Read::Straight(source) => at = pass_on(film, &source, at, end, to).await?,
            }
        }
        Ok(())
    };
    tokio::select! {
        result = sending => result,
        () = closed => Ok(()),
    }
}

/// Send what the site sends, without storing it. Returns where it got to.
async fn pass_on(
    film: &Film,
    source: &Source,
    mut at: u64,
    end: u64,
    to: &mut OwnedWriteHalf,
) -> io::Result<u64> {
    let mut failures = 0;
    while at < end && film.is_straight() {
        let begun = at;
        let answer = source.get(at, end).await.and_then(|answer| {
            source.check(&answer, film.total, film.tag.as_deref())?;
            Ok(answer)
        });
        if matches!(answer, Err(Stop::Changed)) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if let Some(mut answer) = answer.ok().filter(|answer| answer.start == at) {
            while let Ok(Some(chunk)) = answer.chunk().await {
                let chunk = chunk.as_ref();
                let chunk = &chunk[..chunk.len().min((end - at) as usize)];
                to.write_all(chunk).await?;
                at += chunk.len() as u64;
                if !film.is_straight() {
                    break;
                }
            }
        }
        failures = if at > begun { 0 } else { failures + 1 };
        if at < end && film.is_straight() {
            tokio::time::sleep(source.backoff * 2u32.pow(failures.min(4))).await;
        }
    }
    Ok(at)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        let range = |header| parse_range(Some(header), 100);
        assert_eq!(parse_range(None, 100), Ok(None));
        assert_eq!(range("bytes=0-"), Ok(Some((0, 100))));
        assert_eq!(range("bytes=10-19"), Ok(Some((10, 20))));
        assert_eq!(range("bytes=99-500"), Ok(Some((99, 100))));
        assert_eq!(range("bytes=-30"), Ok(Some((70, 100))));
        assert_eq!(range("bytes=-300"), Ok(Some((0, 100))));
        for none in ["bytes=100-", "bytes=200-300", "bytes=-0"] {
            assert_eq!(range(none), Err(()), "{none}");
        }
        // As the standard says: the whole file for what makes no sense.
        for odd in [
            "",
            "bytes",
            "bytes=",
            "bytes=x-",
            "bytes=9-1",
            "bytes=0-1,5-6",
        ] {
            assert_eq!(range(odd), Ok(None), "{odd}");
        }
    }

    #[tokio::test]
    async fn reads_requests() {
        let read = |text: &'static str| async { read_request(text.as_bytes()).await.unwrap() };
        let request = read("GET /a HTTP/1.1\r\nHost: x\r\nRANGE:bytes=1-2\r\n\r\n").await;
        let request = request.unwrap();
        assert_eq!(
            (request.method.as_str(), request.path.as_str()),
            ("GET", "/a")
        );
        assert_eq!(request.range.as_deref(), Some("bytes=1-2"));
        assert!(read("GET /a HTTP/1.1\r\nHost: x\r\n").await.is_none());
        assert!(read("\r\n").await.is_none());
        assert!(read("").await.is_none());
    }
}
