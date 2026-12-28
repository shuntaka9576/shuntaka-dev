//! Strips the types from the apps/web Mermaid renderer (TypeScript) and writes browser JS to
//! `$OUT_DIR/mermaid-renderer.js`, which the binary embeds with `include_str!`.
//! Diagram styling, zoom and cleanup run the same code as production, so no JS copy is kept.
use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::codegen::Codegen;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::{TransformOptions, Transformer};

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let source_path = manifest_dir.join("../../apps/web/src/lib/mermaid-renderer.ts");
    println!("cargo:rerun-if-changed={}", source_path.display());

    let source = std::fs::read_to_string(&source_path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", source_path.display()));
    let js = strip_types(&source, &source_path);

    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("mermaid-renderer.js");
    std::fs::write(&out, js).unwrap_or_else(|e| panic!("cannot write {}: {e}", out.display()));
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
