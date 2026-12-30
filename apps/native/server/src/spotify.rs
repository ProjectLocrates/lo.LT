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
        read(&api, &token, &format!("playlists/{id}?fields=name,owner(id),snapshot_id")).await?;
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
    Ok(Json(json!({"name":list["name"],"rows":rows})))
}
