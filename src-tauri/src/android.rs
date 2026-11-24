use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime};

pub struct LockPinAndroid<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("lockpin-android")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.lockpin.app", "LockPinPlugin")?;
            app.manage(LockPinAndroid(handle));
            Ok(())
        })
        .build()
}

async fn call<R: Runtime, P: Serialize + Send + 'static, T: DeserializeOwned + Send + 'static>(
    app: &AppHandle<R>,
    method: &'static str,
    payload: P,
) -> Result<T, String> {
    let handle = app.state::<LockPinAndroid<R>>().0.clone();
    tauri::async_runtime::spawn_blocking(move || handle.run_mobile_plugin::<T>(method, payload))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveFile {
    filename: String,
    mime_type: String,
    data: String,
}

#[derive(Deserialize)]
struct Saved {
    saved: bool,
}

#[derive(Deserialize)]
struct Status {
    available: bool,
}

#[derive(Serialize)]
struct Secret {
    secret: String,
}

#[derive(Deserialize)]
struct SecretOut {
    secret: String,
}

#[derive(Serialize, Deserialize)]
struct Blob {
    blob: String,
}

fn mime_for(filename: &str) -> &'static str {
    match std::path::Path::new(filename).extension().and_then(|e| e.to_str()) {
        Some("json") => "application/json",
        Some("csv") => "text/csv",
        Some("txt") => "text/plain",
        _ => "application/octet-stream",
    }
}

pub async fn save_file<R: Runtime>(app: &AppHandle<R>, filename: String, data: Vec<u8>) -> Result<bool, String> {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    let payload = SaveFile {
        mime_type: mime_for(&filename).to_string(),
        filename,
        data: BASE64.encode(&data),
    };
    let out: Saved = call(app, "saveFile", payload).await?;
    Ok(out.saved)
}

#[derive(Deserialize)]
struct Name {
    name: String,
}

pub async fn device_name<R: Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    let out: Name = call(app, "deviceName", ()).await?;
    Ok(out.name)
}

pub async fn biometric_available<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    let out: Status = call(app, "biometricStatus", ()).await?;
    Ok(out.available)
}

pub async fn biometric_protect<R: Runtime>(app: &AppHandle<R>, secret: String) -> Result<String, String> {
    let out: Blob = call(app, "biometricProtect", Secret { secret }).await?;
    Ok(out.blob)
}

pub async fn biometric_unprotect<R: Runtime>(app: &AppHandle<R>, blob: String) -> Result<String, String> {
    let out: SecretOut = call(app, "biometricUnprotect", Blob { blob }).await?;
    Ok(out.secret)
}
