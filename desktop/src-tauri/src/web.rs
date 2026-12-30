//! Update check and "is the site up?".

use std::time::Duration;

use reqwest::{redirect::Policy, Client};
use serde::{Deserialize, Serialize};

const SITE: &str = "https://films.chrisj.uk";
const LATEST_RELEASE: &str = "https://api.github.com/repos/chrisJuresh/films/releases/latest";
const TAG_PREFIX: &str = "films-desktop-v";

/// `latest` is None when GitHub couldn't tell us.
#[derive(Serialize)]
pub struct UpdateInfo {
    current: String,
    latest: Option<String>,
    url: Option<String>,
    available: bool,
    asset_url: Option<String>,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

/// Is there a newer release on GitHub, and where is its installer for this PC?
#[tauri::command]
pub async fn check_update() -> UpdateInfo {
    let release = latest_release().await.ok();
    update_info(
        env!("CARGO_PKG_VERSION"),
        release,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

async fn latest_release() -> reqwest::Result<Release> {
    let client = Client::builder()
        .user_agent("films-desktop")
        .timeout(Duration::from_secs(15))
        .build()?;
    client
        .get(LATEST_RELEASE)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

fn update_info(current: &str, release: Option<Release>, os: &str, arch: &str) -> UpdateInfo {
    let mut info = UpdateInfo {
        current: current.to_string(),
        latest: None,
        url: None,
        available: false,
        asset_url: None,
    };
    let Some(release) = release else { return info };
    let Some(latest) = release
        .tag_name
        .strip_prefix(TAG_PREFIX)
        .filter(|v| version(v).is_some())
    else {
        return info;
    };
    info.available = version(latest) > version(current);
    info.latest = Some(latest.to_string());
    info.asset_url = installer(&release.assets, os, arch);
    info.url = Some(release.html_url);
    info
}

/// "1.2.3" as something comparable; None if it isn't plain numbers.
fn version(v: &str) -> Option<[u32; 3]> {
    let mut parts = v.split('.').map(|n| n.parse().ok());
    let version = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(version)
}

fn installer(assets: &[Asset], os: &str, arch: &str) -> Option<String> {
    let suffix = match os {
        "windows" => "-setup.exe",
        "macos" => ".dmg",
        "linux" => ".AppImage",
        _ => return None,
    };
    let arch_names: &[&str] = match arch {
        "x86_64" => &["x64", "x86_64", "amd64", "universal"],
        "aarch64" => &["aarch64", "arm64", "universal"],
        _ => return None,
    };
    let fits = |name: &str| {
        name.strip_suffix(suffix).is_some_and(|rest| {
            arch_names
                .iter()
                .any(|arch| rest.ends_with(&format!("_{arch}")))
        })
    };
    assets
        .iter()
        .find(|a| fits(&a.name))
        .map(|a| a.browser_download_url.clone())
}

/// Any answer at all counts, including a redirect to the Cloudflare login.
#[tauri::command]
pub async fn site_reachable() -> bool {
    answers(SITE, Duration::from_secs(5)).await
}

async fn answers(url: &str, timeout: Duration) -> bool {
    let client = Client::builder()
        .user_agent("films-desktop")
        .redirect(Policy::none())
        .timeout(timeout)
        .build();
    match client {
        Ok(client) => client.get(url).send().await.is_ok(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::serve;

    fn release(tag: &str) -> Release {
        let names = [
            "Film.Index_0.3.0_aarch64.dmg",
            "Film.Index_0.3.0_amd64.AppImage",
            "Film.Index_0.3.0_amd64.deb",
            "Film.Index_0.3.0_x64-setup.exe",
            "Film.Index_0.3.0_x64-setup.exe.sig",
            "Film.Index_0.3.0_x64_en-US.msi",
        ];
        let asset = |n: &str| Asset {
            name: n.into(),
            browser_download_url: format!("https://dl/{n}"),
        };
        Release {
            tag_name: tag.into(),
            html_url: "https://release".into(),
            assets: names.iter().map(|n| asset(n)).collect(),
        }
    }

    #[test]
    fn compares_versions() {
        assert!(version("0.10.0") > version("0.9.9"));
        assert!(version("1.0.0") > version("0.99.99"));
        assert_eq!(version("0.2.0-beta"), None);
        assert_eq!(version("0.2"), None);
        assert_eq!(version("0.2.0.1"), None);
        assert_eq!(version(""), None);
    }

    #[test]
    fn picks_the_installer_for_this_machine() {
        let assets = release("").assets;
        let pick = |os, arch| installer(&assets, os, arch);
        assert_eq!(
            pick("windows", "x86_64").unwrap(),
            "https://dl/Film.Index_0.3.0_x64-setup.exe"
        );
        assert_eq!(
            pick("macos", "aarch64").unwrap(),
            "https://dl/Film.Index_0.3.0_aarch64.dmg"
        );
        assert_eq!(
            pick("linux", "x86_64").unwrap(),
            "https://dl/Film.Index_0.3.0_amd64.AppImage"
        );
        assert_eq!(pick("macos", "x86_64"), None);
        assert_eq!(pick("windows", "aarch64"), None);
        assert_eq!(pick("freebsd", "x86_64"), None);
    }

    #[test]
    fn reports_updates_only_when_sure() {
        let info = |release| update_info("0.2.0", release, "windows", "x86_64");
        let newer = info(Some(release("films-desktop-v0.3.0")));
        assert!(newer.available && newer.asset_url.is_some());
        assert_eq!(newer.latest.as_deref(), Some("0.3.0"));
        assert!(!info(Some(release("films-desktop-v0.2.0"))).available);
        assert!(!info(Some(release("films-desktop-v0.1.12"))).available);
        for unknown in [
            None,
            Some(release("something-v9.0.0")),
            Some(release("films-desktop-vnext")),
        ] {
            let info = info(unknown);
            assert!(
                !info.available
                    && info.latest.is_none()
                    && info.url.is_none()
                    && info.asset_url.is_none()
            );
        }
    }

    #[tokio::test]
    async fn any_answer_means_reachable() {
        let second = Duration::from_secs(1);
        let (url, _) = serve(vec![
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\n\r\n".into(),
        ]);
        assert!(answers(&url, second).await);
        let (url, _) = serve(vec![
            "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n".into(),
        ]);
        assert!(answers(&url, second).await);
        assert!(!answers("http://127.0.0.1:1/", second).await);
    }
}
