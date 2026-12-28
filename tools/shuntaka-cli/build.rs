//! Strip types from the shared web renderers and embed their JS in the CLI.
//! Diagram styling, zoom and cleanup run the same code as production, so no JS copy is kept.
//! globals.css is compiled with the PostCSS setup of apps/web for the same reason (src/css.rs).
use std::path::{Path, PathBuf};

#[path = "src/css.rs"]
mod css;

use oxc::allocator::Allocator;
use oxc::codegen::Codegen;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::{TransformOptions, Transformer};

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    for name in ["mermaid-renderer", "html-embed"] {
        let source_path = manifest_dir.join(format!("../../apps/web/src/lib/{name}.ts"));
        println!("cargo:rerun-if-changed={}", source_path.display());

        let source = std::fs::read_to_string(&source_path)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", source_path.display()));
        let js = strip_types(&source, &source_path);

        let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(format!("{name}.js"));
        std::fs::write(&out, js).unwrap_or_else(|e| panic!("cannot write {}: {e}", out.display()));
    }

    embed_globals_css(&manifest_dir.join("../.."));
}

/// Compiles globals.css as production does. Tailwind also emits the utilities it finds in
/// apps/web, so the whole of apps/web/src is watched along with the compile inputs
fn embed_globals_css(repo_root: &Path) {
    for input in css::INPUTS.iter().chain(&["apps/web/src"]) {
        println!("cargo:rerun-if-changed={}", repo_root.join(input).display());
    }

    let compiled = css::compile_globals_css(repo_root)
        .unwrap_or_else(|e| panic!("{e}\nRun `bun install` at the repository root first"));
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("globals.css");
    std::fs::write(&out, compiled)
        .unwrap_or_else(|e| panic!("cannot write {}: {e}", out.display()));
}

fn strip_types(source: &str, path: &Path) -> String {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::ts()).parse();
    assert!(
        parsed.diagnostics.is_empty(),
        "syntax errors in {}: {:?}",
        path.display(),
        parsed.diagnostics
    );
    let mut program = parsed.program;

    let scoping = SemanticBuilder::new()
        .build(&program)
        .semantic
        .into_scoping();
    // Only remove TypeScript types; do not downlevel any syntax
    let options = TransformOptions::from_target("esnext").expect("esnext is a valid target");
    let transformed =
        Transformer::new(&allocator, path, &options).build_with_scoping(scoping, &mut program);
    assert!(
        transformed.diagnostics.is_empty(),
        "transform errors in {}: {:?}",
        path.display(),
        transformed.diagnostics
    );

    Codegen::new().build(&program).code
}
