pub mod config;
pub mod engine;
pub mod filter;
pub mod guess;
pub mod log;
pub mod mutate;
pub mod net;
pub mod parse;
pub mod portable;
pub mod preflight;
pub mod source;

mod commands;
mod probe;
mod debug_net;
mod lan;
mod ports;
mod analysis;
mod receiver;
mod rates;
mod serial_debug;
mod state;

use state::AppState;
use tauri::Manager;

#[tauri::command]
async fn tool_activity(app: tauri::AppHandle) -> Result<(Option<&'static str>, Option<&'static str>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let receive = app.state::<parking_lot::Mutex<receiver::Receiver>>().lock().activity();
        let debug = app.state::<std::sync::Arc<debug_net::Debugger>>().activity();
        (receive, debug)
    }).await.map_err(|e| e.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .manage(std::sync::Arc::new(debug_net::Debugger::default()))
        .manage(analysis::Analysis::default())
        .manage(parking_lot::Mutex::new(receiver::Receiver::default()))
        .manage(std::sync::Arc::new(serial_debug::SerialManager::default()))
        // 窗口在这儿建而不是让 Tauri 照配置自动建（`"create": false`），
        // Webview 的数据目录和 Windows 的界面效果需要在建窗口前指定。
        .setup(|app| {
            let config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .expect("tauri.conf.json 里缺少窗口配置");

            let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
            #[cfg(not(debug_assertions))]
            let builder = builder.initialization_script(
                "window.addEventListener('contextmenu', event => event.preventDefault());",
            );
            #[cfg(windows)]
            let builder = {
                use tauri::window::{Color, Effect, EffectsBuilder};
                // WebView2 和外层 HWND 都要透明，桌面合成器才能采样窗口背后的内容。
                builder
                    .transparent(true)
                    .effects(EffectsBuilder::new()
                        .effect(Effect::Acrylic)
                        .color(Color(240, 240, 240, 40))
                        .build())
                    .initialization_script("window.__DESKTOP_ACRYLIC__ = true;")
            };
            // WKWebView 使用系统管理的存储，避免在 .app 内创建可写目录。
            #[cfg(not(target_os = "macos"))]
            let builder = match portable::data_dir() {
                Some(dir) => builder.data_directory(dir),
                None => builder,
            };
            builder.build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tool_activity,
            debug_net::debug_open,
            debug_net::debug_addresses,
            debug_net::debug_capture,
            debug_net::debug_archive_set,
            debug_net::archive::debug_archive_page,
            debug_net::debug_reply_rule,
            debug_net::debug_close,
            debug_net::debug_send,
            debug_net::debug_view,
            debug_net::debug_stop_repeat,
            serial_debug::serial_list_ports,
            serial_debug::serial_open,
            serial_debug::serial_close,
            serial_debug::serial_send,
            serial_debug::serial_start_repeat,
            serial_debug::serial_stop_repeat,
            serial_debug::serial_status,
            serial_debug::serial_view,
            probe::probe_target,
            lan::scan_adapters,
            lan::scan_plan,
            lan::scan_batch,
            ports::local_ports,
            analysis::analysis_open,
            analysis::analysis_close,
            analysis::analysis_view,
            analysis::analysis_second,
            analysis::analysis_page,
            analysis::analysis_packet,
            analysis::analysis_anomaly,
            receiver::start_receiver,
            receiver::stop_receiver,
            receiver::receiver_status,
            receiver::receiver_rates,
            commands::sender_rates,
            receiver::receiver_history_page,
            receiver::receiver_history_find,
            receiver::receiver_packet,
            receiver::receiver_preview,
            receiver::receiver_recording,
            commands::open_file,
            commands::close_file,
            commands::file_info,
            commands::source_line,
            commands::preview,
            commands::guess_parse,
            commands::network_interfaces,
            commands::start_send,
            commands::pause_send,
            commands::resume_send,
            commands::step_send,
            commands::stop_send,
            commands::engine_status,
            commands::recent_frames,
            commands::sent_frame,
            commands::log_entries,
            commands::error_groups,
            commands::clear_log,
            commands::preflight_check,
            commands::save_profile,
            commands::load_profile,
            commands::app_dir,
        ])
        .build(tauri::generate_context!())
        .expect("Tauri 应用启动失败")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                use serial_debug::{ExitAction, SerialManager};
                use std::sync::Arc;

                let serial = app.state::<Arc<SerialManager>>();
                let action = serial.request_exit();
                if action == ExitAction::Proceed || code == Some(tauri::RESTART_EXIT_CODE) {
                    app.state::<parking_lot::Mutex<receiver::Receiver>>().lock().stop();
                    return;
                }
                api.prevent_exit();
                if let ExitAction::WaitUntil(deadline) = action {
                    let manager = Arc::clone(serial.inner());
                    let app_handle = app.clone();
                    let code = code.unwrap_or(0);
                    let cleanup = std::thread::Builder::new()
                        .name("serial-exit".into())
                        .spawn(move || {
                            manager.wait_for_exit(deadline);
                            app_handle.exit(code);
                        });
                    if cleanup.is_err() {
                        serial.wait_for_exit(std::time::Duration::ZERO);
                        app.exit(code);
                    }
                }
            }
        });
}
