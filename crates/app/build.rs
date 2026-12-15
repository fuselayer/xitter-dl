fn main() {
    // Windows embeds the icon as a resource during the Tauri build script.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    // Reads tauri.conf.json, validates it, and generates the context the
    // `generate_context!` macro expands at compile time.
    tauri_build::build()
}
