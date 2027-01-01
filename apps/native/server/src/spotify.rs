//! One-shot personal playlist transfer. Tokens never leave this request.
use crate::token::new_token;
use axum::{extract::Query, http::StatusCode, routing::get, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

#[cfg(target_os = "android")]
type Browser = Box<dyn Fn(String) -> bool + Send + Sync>;
#[cfg(target_os = "android")]
static BROWSER: std::sync::OnceLock<Browser> = std::sync::OnceLock::new();
#[cfg(target_os = "android")]
pub fn set_spotify_browser(open: Browser) {
    let _ = BROWSER.set(open);
}

#[cfg(target_os = "android")]
const RETURN: &str = r#"<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>lo.LT</title><body style="background:#16151b;color:white;font:18px system-ui;text-align:center;padding:15vh 5vw"><h1>lo.LT</h1><a style="display:inline-block;padding:16px;color:black;background:#ff90bb;border-radius:32px" href="lolt://spotify/return">Return to lo.LT</a><p>If the app does not open, switch back to it manually.</p><script>history.replaceState(null,"","/done");location.replace("lolt://spotify/return")</script>"#;
#[cfg(windows)]
const RETURN: &str = "You can close this tab and return to lo.LT.";
type Failure = (StatusCode, &'static str);
const NETWORK: Failure =
    (StatusCode::BAD_GATEWAY, "Spotify did not respond. Retry or use a playlist JSON file.");
#[derive(Deserialize)]
pub(crate) struct Transfer {
    client: String,
    playlist: String,
}
#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
}

async fn authorize(client: &str) -> Result<String, Failure> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|_| {
        (StatusCode::CONFLICT, "Could not start the local Spotify callback. Retry sign-in.")
    })?;
    let redirect = format!("http://{}/callback", listener.local_addr().map_err(|_| NETWORK)?);
    let verifier = format!("{}{}", new_token(), new_token());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = new_token();
    let url = url::Url::parse_with_params(
        "https://accounts.spotify.com/authorize",
        [
            ("client_id", client),
            ("response_type", "code"),
            ("redirect_uri", redirect.as_str()),
            ("state", &state),
            ("scope", "playlist-read-private"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
        ],
    )
    .map_err(|_| NETWORK)?;
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    let router = Router::new().route(
        "/callback",
        get(move |Query(q): Query<Callback>| async move {
            if q.state != state {
                return axum::response::Html("Invalid state. Return to lo.LT and retry.");
            }
            let _ = tx.try_send(q.code);
            axum::response::Html(RETURN)
        }),
    );
    #[cfg(target_os = "android")]
    if !BROWSER.get().is_some_and(|open| open(url.to_string())) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "Could not open the browser. Check the default browser on this phone.",
        ));
    }
    #[cfg(windows)]
    std::process::Command::new("explorer.exe").arg(url.as_str()).spawn().map_err(|_| NETWORK)?;
    let serve = async {
        let _ = axum::serve(listener, router).await;
    };
    let code = tokio::select! {
    _=serve=>return Err(NETWORK),
    result=tokio::time::timeout(Duration::from_secs(240),rx.recv())=>result.ok().flatten().flatten().ok_or((StatusCode::UNAUTHORIZED,"Sign-in cancelled or expired. Check your Spotify redirect URI."))?
    };
    let res = http()?
        .post("https://accounts.spotify.com/api/token")
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", client),
            ("code", &code),
            ("redirect_uri", redirect.as_str()),
            ("code_verifier", &verifier),
        ])
        .send()
        .await
        .map_err(|_| NETWORK)?;
    let data: Value = res.json().await.map_err(|_| NETWORK)?;
    data["access_token"].as_str().map(String::from).ok_or((
        StatusCode::UNAUTHORIZED,
        "Spotify rejected sign-in. Check your client ID and redirect URI.",
    ))
}
fn http() -> Result<reqwest::Client, Failure> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| NETWORK)
}
async fn read(api: &reqwest::Client, token: &str, path: &str) -> Result<Value, Failure> {
    let r = api
        .get(format!("https://api.spotify.com/v1/{path}"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| NETWORK)?;
    match r.status().as_u16() {
        200 => r.json().await.map_err(|_| NETWORK),
        429 => Err((StatusCode::TOO_MANY_REQUESTS, "Spotify rate limit reached. Try again later.")),
        401 | 403 | 404 => Err((
            StatusCode::FORBIDDEN,
            "Spotify cannot open this playlist. Check account access or use your export.",
        )),
        _ => Err(NETWORK),
    }
}
pub(crate) async fn transfer(Json(input): Json<Transfer>) -> Result<Json<Value>, Failure> {
    let id = input.playlist;
    if id.len() != 22
        || !id.bytes().all(|b| b.is_ascii_alphanumeric())
        || input.client.len() != 32
        || !input.client.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err((StatusCode::BAD_REQUEST, "Check the playlist link and Spotify client ID."));
    }
    let token = authorize(&input.client).await?;
    let api = http()?;
    let user = read(&api, &token, "me").await?;
    let list =
        read(&api, &token, &format!("playlists/{id}?fields=name,owner(id),snapshot_id,images"))
            .await?;
    if user["id"].as_str().is_none() || user["id"] != list["owner"]["id"] {
        return Err((StatusCode::FORBIDDEN, "Only your own playlists can be transferred."));
    }
    let mut rows = Vec::new();
    loop {
        let offset = rows.len();
        let page =
            read(&api, &token, &format!("playlists/{id}/items?limit=50&offset={offset}")).await?;
        let items = page["items"].as_array().ok_or(NETWORK)?;
        for row in items {
            let t = row.get("item").or_else(|| row.get("track")).unwrap_or(&Value::Null);
            rows.push(if t["type"] == "track" && t["is_local"] != true {
                json!({"title":t["name"],"artist":t["artists"][0]["name"],"ms":t["duration_ms"]})
            } else {
                Value::Null
            });
        }
        if page["next"].is_null() {
            break;
        }
        if items.is_empty() || rows.len() >= 10000 {
            return Err(NETWORK);
        }
    }
    Ok(Json(
        json!({"name":list["name"],"rows":rows,"sourceId":id,"image":list["images"][0]["url"]}),
    ))
}

// Exportify by Ruuen. Only the validated public ID is forwarded, never the pasted URL or a token.
#[derive(Deserialize)]
pub(crate) struct PublicList {
    playlist: String,
}
const PROVIDER: &str = "https://exportify.madebyruuen.com/api";
const UNAVAILABLE: Failure = (
    StatusCode::BAD_GATEWAY,
    "Could not read the public playlist. Check that it is public, retry later or use a CSV.",
);
const PARTIAL: Failure =
    (StatusCode::BAD_GATEWAY, "Incomplete playlist returned. Nothing saved. Retry or use a CSV.");
async fn public_json(req: reqwest::RequestBuilder) -> Result<Value, Failure> {
    let mut res = req.send().await.map_err(|_| UNAVAILABLE)?;
    match res.status().as_u16() {
        200 => {}
        429 => return Err((StatusCode::TOO_MANY_REQUESTS, "Exportify is busy. Try again later.")),
        400 | 403 | 404 => {
            return Err((
                StatusCode::NOT_FOUND,
                "Playlist unavailable. Private lists require an export or Spotify sign-in.",
            ))
        }
        _ => return Err(UNAVAILABLE),
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| UNAVAILABLE)? {
        if data.len() + chunk.len() > 12_000_000 {
            return Err(PARTIAL);
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)
}
fn page_rows(page: &Value, rows: &mut Vec<Value>, total: usize) -> Result<bool, Failure> {
    let items = page["items"].as_array().ok_or(UNAVAILABLE)?;
    if items.is_empty() || rows.len() + items.len() > total {
        return Err(PARTIAL);
    }
    for item in items {
        let t = &item["track"];
        let title = t["name"].as_str().unwrap_or("").trim();
        let artist = t["artists"][0]["name"].as_str().unwrap_or("").trim();
        rows.push(if title.is_empty() || artist.is_empty() {
            Value::Null
        } else {
            json!({"title":title,"artist":artist})
        });
    }
    let more = page["next"].as_str().is_some_and(|s| !s.is_empty());
    if more != (rows.len() < total) {
        return Err(PARTIAL);
    }
    Ok(more)
}
pub(crate) async fn public_list(Json(input): Json<PublicList>) -> Result<Json<Value>, Failure> {
    let id = input.playlist;
    if id.len() != 22 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err((StatusCode::BAD_REQUEST, "Use a full Spotify playlist link."));
    }
    let api = http()?;
    let info = public_json(
        api.get(format!("{PROVIDER}/getPlaylist"))
            .query(&[("playlistUrl", format!("https://open.spotify.com/playlist/{id}"))]),
    )
    .await?;
    if info["id"].as_str() != Some(id.as_str()) {
        return Err(UNAVAILABLE);
    }
    let total = info["tracks"]["total"].as_u64().ok_or(UNAVAILABLE)?;
    if total == 0 || total > 10000 {
        return Err((StatusCode::BAD_REQUEST, "Use a playlist with 1 to 10,000 entries."));
    }
    let mut rows = vec![];
    for _ in 0..100 {
        // Use only fixed provider endpoints. Never follow a URL returned by a provider.
        let mut req =
            api.get(format!("{PROVIDER}/getPlaylistTracks")).query(&[("playlistId", &id)]);
        if !rows.is_empty() {
            req = req.query(&[("offset", rows.len())]);
        }
        let page = public_json(req).await?;
        if !page_rows(&page, &mut rows, total as usize)? {
            if rows.iter().all(Value::is_null) {
                return Err(UNAVAILABLE);
            }
            return Ok(Json(
                json!({"sourceId":id,"image":info["images"][0]["url"],"name":info["name"].as_str().unwrap_or("Imported playlist"),"rows":rows}),
            ));
        }
    }
    Err(PARTIAL)
}
#[cfg(test)]
mod public_tests {
    use super::*;
    #[test]
    fn public_pages() {
        let mut rows = vec![];
        let page = json!({"items":[{"track":{"name":"Example","artists":[{"name":"Demo"}]}}],"next":"next"});
        assert!(page_rows(&page, &mut rows, 2).unwrap());
        assert!(!page_rows(&json!({"items":[{"track":null}]}), &mut rows, 2).unwrap());
        assert_eq!(rows[0]["artist"], "Demo");
        assert!(rows[1].is_null());
        assert!(page_rows(&json!({"items":[{}]}), &mut vec![], 2).is_err());
        assert!(page_rows(&page, &mut vec![], 1).is_err());
    }
    #[tokio::test]
    #[ignore = "external metadata check"]
    async fn live_public_sample() {
        let Json(result) =
            public_list(Json(PublicList { playlist: "3cEYpjA9oz9GiPac4AsH4n".into() }))
                .await
                .unwrap();
        assert!(!result["rows"].as_array().unwrap().is_empty());
    }
}

#[derive(Deserialize)]
pub(crate) struct Art {
    playlist: String,
    image: Option<String>,
}

fn trusted_image(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else { return false };
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (host == "i.scdn.co"
            || host == "mosaic.scdn.co"
            || host == "image-cdn.spotifycdn.com"
            || (host.starts_with("image-cdn-") && host.ends_with(".spotifycdn.com")))
}
pub(crate) async fn artwork(
    Json(input): Json<Art>,
) -> Result<([(&'static str, &'static str); 2], Vec<u8>), Failure> {
    let id = input.playlist;
    if id.len() != 22 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err((StatusCode::BAD_REQUEST, "Invalid playlist link."));
    }
    let api = http()?;
    let missing = (
        StatusCode::NOT_FOUND,
        "No cover available. Choose a photo or use a public playlist link.",
    );
    let src = if let Some(image) = input.image {
        image
    } else {
        let info = public_json(
            api.get(format!("{PROVIDER}/getPlaylist"))
                .query(&[("playlistUrl", format!("https://open.spotify.com/playlist/{id}"))]),
        )
        .await?;
        if info["id"].as_str() != Some(id.as_str()) {
            return Err(missing);
        }
        info["images"][0]["url"].as_str().ok_or(missing)?.to_owned()
    };
    if !trusted_image(&src) {
        return Err(missing);
    }
    let mut response = api.get(src).send().await.map_err(|_| missing)?;
    if !response.status().is_success() {
        return Err(missing);
    }
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await.map_err(|_| missing)? {
        if bytes.len() + chunk.len() > 8_000_000 {
            return Err(missing);
        }
        bytes.extend_from_slice(&chunk);
    }
    let mime = if bytes.starts_with(&[255, 216, 255]) {
        "image/jpeg"
    } else if bytes.starts_with(&[137, 80, 78, 71]) {
        "image/png"
    } else if bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return Err(missing);
    };
    Ok(([("content-type", mime), ("cache-control", "private, no-store")], bytes))
}
#[cfg(test)]
mod artwork_tests {
    use super::*;
    #[test]
    fn restrict_origins() {
        assert!(trusted_image("https://image-cdn-fa.spotifycdn.com/image/x"));
        for bad in [
            "http://i.scdn.co/image/x",
            "https://i.scdn.co.evil.com/x",
            "https://localhost/x",
            "https://i.scdn.co:9999/image",
        ] {
            assert!(!trusted_image(bad));
        }
    }
    #[tokio::test]
    #[ignore = "external image check"]
    async fn sample() {
        let id = "3cEYpjA9oz9GiPac4AsH4n".to_owned();
        let Json(result) = public_list(Json(PublicList { playlist: id.clone() })).await.unwrap();
        let image = result["image"].as_str().unwrap().to_owned();
        for url in [Some(image), None] {
            let (_, data) = artwork(Json(Art { playlist: id.clone(), image: url })).await.unwrap();
            assert!(data.len() > 1000);
        }
    }
}
