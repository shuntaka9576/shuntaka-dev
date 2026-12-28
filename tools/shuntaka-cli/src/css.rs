//! Compiles apps/web/src/app/globals.css with the PostCSS setup of apps/web
//! (scripts/compile-globals-css.mjs), so the preview serves the same CSS as production:
//! Tailwind's theme and preflight included. build.rs embeds the result, and with `--root` the
//! server compiles the checkout's file. build.rs includes this file, so it only uses std.
use std::path::Path;
use std::process::Command;

/// The compile script, relative to the repository root
pub const SCRIPT: &str = "tools/shuntaka-cli/scripts/compile-globals-css.mjs";

/// Files the compiled CSS depends on, relative to the repository root. When one of them changes,
/// build.rs runs again and the server compiles the CSS again. Tailwind also emits the utilities it finds in
/// apps/web/src, which only build.rs watches (with --root, restart after changing those classes)
pub const INPUTS: &[&str] = &[
    "apps/web/src/app/globals.css",
    "apps/web/postcss.config.mjs",
    "apps/web/package.json",
    "bun.lock",
    SCRIPT,
];

/// Runs the compile script of the repository at `repo_root` with bun. It needs `bun install`.
pub fn compile_globals_css(repo_root: &Path) -> Result<String, String> {
    let script = repo_root.join(SCRIPT);
    let output = Command::new("bun")
        .arg(&script)
        .output()
        .map_err(|e| format!("cannot run bun {}: {e}", script.display()))?;
    if !output.status.success() {
        return Err(format!(
            "bun {} failed ({}): {}",
            script.display(),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    String::from_utf8(output.stdout).map_err(|e| format!("{SCRIPT} printed non-UTF-8 CSS: {e}"))
}
