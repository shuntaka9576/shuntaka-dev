use std::process::Command;

#[test]
fn version_reports_the_build_tag_or_dev_regardless_of_runtime_env() {
    let tag = option_env!("SHUNTAKA_RELEASE_TAG")
        .filter(|tag| !tag.is_empty())
        .unwrap_or("dev");
    for flag in ["--version", "-V"] {
        let output = Command::new(env!("CARGO_BIN_EXE_shuntaka"))
            .env("SHUNTAKA_RELEASE_TAG", "runtime-override")
            .arg(flag)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("shuntaka {tag}\n")
        );
    }
}
