//! Fetching parts of a film from the site.

use std::time::Duration;

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, CONTENT_RANGE, CONTENT_TYPE, COOKIE, ETAG, RANGE,
};
use reqwest::{Client, Response, StatusCode};
use tauri::WebviewWindow;

use crate::player;

pub const LOGIN_NEEDED: &str =
    "Cloudflare Access blocked the app — no login session. Set up a CF Access service token.";

/// Why a film, or a part of it, didn't arrive.
#[derive(Debug, Clone, PartialEq)]
pub enum Stop {
    /// May well work in a moment.
    Retry(String),
    Fail(String),
    /// The problem is on this PC.
    Disk(String),
    /// The server has another file now, so what we have of the film is no use.
    Changed,
}

pub struct Source {
    client: Client,
    pub url: String,
    /// Pause after the first failure; doubles each time.
    pub backoff: Duration,
}

/// The start of a response: which bytes follow, and of what.
pub struct Answer {
    pub start: u64,
    pub end: u64,
    pub total: u64,
    /// The file's ETag, which changes when the file does.
    pub tag: Option<String>,
    pub kind: String,
    body: Option<Response>,
}

impl Answer {
    /// The next bytes, or None at the end.
    pub async fn chunk(&mut self) -> Result<Option<impl AsRef<[u8]>>, Stop> {
        match &mut self.body {
            Some(body) => body.chunk().await.map_err(retry),
            None => Ok(None),
        }
    }

    /// Could this be the same file as one of `total` bytes with this tag?
    pub fn same_file(&self, total: Option<u64>, tag: Option<&str>) -> bool {
        total.is_none_or(|total| total == self.total)
            && (tag.is_none() || self.tag.is_none() || tag == self.tag.as_deref())
    }
}

fn retry(error: reqwest::Error) -> Stop {
    Stop::Retry(error.without_url().to_string())
}

impl Source {
    pub fn new(url: String, headers: HeaderMap) -> Result<Source, String> {
        let client = Client::builder()
            .user_agent("films-desktop")
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Source {
            client,
            url,
            backoff: Duration::from_secs(1),
        })
    }

    /// Ask for bytes `start..end`. A server that can't send parts sends the whole file,
    /// so check where the answer starts and ends.
    pub async fn get(&self, start: u64, end: u64) -> Result<Answer, Stop> {
        let range = format!("bytes={start}-{}", end.max(start + 1) - 1);
        let request = self.client.get(&self.url).header(RANGE, range);
        let response = request.send().await.map_err(retry)?;

        let status = response.status();
        let header = |name: HeaderName| response.headers().get(name)?.to_str().ok();
        let range = header(CONTENT_RANGE).and_then(parse_content_range);
        let tag = header(ETAG).map(|tag| tag.trim_start_matches("W/").to_string());
        let kind = header(CONTENT_TYPE).unwrap_or("application/octet-stream");
        let kind = kind.to_string();
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            // Nothing past the end: fine if that is where we asked from.
            let total = range.and_then(|r| r.total).ok_or(Stop::Changed)?;
            return Ok(Answer {
                start: total,
                end: total,
                total,
                tag,
                kind,
                body: None,
            });
        }
        if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
            return Err(Stop::Retry(format!("HTTP {status}")));
        }
        if !status.is_success() {
            return Err(Stop::Fail(format!("Download failed (HTTP {status})")));
        }
        // Not signed in: Cloudflare sends its login page instead of the film.
        let at_login = response
            .url()
            .host_str()
            .is_some_and(|h| h.ends_with("cloudflareaccess.com"));
        if at_login || kind.starts_with("text/html") {
            return Err(Stop::Fail(LOGIN_NEEDED.to_string()));
        }

        let length = response.content_length();
        let (start, total) = match range.filter(|_| status == StatusCode::PARTIAL_CONTENT) {
            Some(range) => (range.start.unwrap_or(0), range.total),
            None => (0, length),
        };
        let total = total
            .filter(|&total| total > 0)
            .ok_or_else(|| Stop::Fail("The server didn't say how big the film is.".into()))?;
        Ok(Answer {
            start,
            end: length.map_or(total, |length| total.min(start + length)),
            total,
            tag,
            kind,
            body: Some(response),
        })
    }
}

/// What signs the app in: the service token the site gave it, or else the window's cookies.
pub fn auth_headers(
    window: &WebviewWindow,
    id: Option<String>,
    secret: Option<String>,
) -> Result<HeaderMap, String> {
    let value = |v: &str| {
        let mut value = HeaderValue::from_str(v)
            .map_err(|_| "The Cloudflare login isn't valid.".to_string())?;
        value.set_sensitive(true);
        Ok::<_, String>(value)
    };
    let mut headers = HeaderMap::new();
    if let (Some(id), Some(secret)) = (id, secret) {
        headers.insert("CF-Access-Client-Id", value(&id)?);
        headers.insert("CF-Access-Client-Secret", value(&secret)?);
    } else if let Some(cookie) = player::cf_cookie_header(window) {
        headers.insert(COOKIE, value(&cookie)?);
    }
    Ok(headers)
}

#[derive(Debug, PartialEq)]
struct ContentRange {
    start: Option<u64>,
    total: Option<u64>,
}

/// `bytes 5-9/10`, `bytes 5-9/*` or `bytes */10`.
fn parse_content_range(value: &str) -> Option<ContentRange> {
    let (range, total) = value.trim().strip_prefix("bytes ")?.split_once('/')?;
    let start = match range.trim() {
        "*" => None,
        range => Some(range.split_once('-')?.0.trim().parse().ok()?),
    };
    let total = match total.trim() {
        "*" => None,
        total => Some(total.parse().ok()?),
    };
    Some(ContentRange { start, total })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_range() {
        let range = |start, total| Some(ContentRange { start, total });
        assert_eq!(
            parse_content_range("bytes 5-9/10"),
            range(Some(5), Some(10))
        );
        assert_eq!(parse_content_range("bytes 5-9/*"), range(Some(5), None));
        assert_eq!(parse_content_range("bytes */10"), range(None, Some(10)));
        for bad in [
            "",
            "bytes",
            "bytes 5/10",
            "bytes x-9/10",
            "bytes 5-9/x",
            "items 0-1/2",
        ] {
            assert_eq!(parse_content_range(bad), None, "{bad}");
        }
    }
}
