//! Compile `api/proto/msn/guard/v1/guard.proto` with protox (pure-Rust proto compiler, no protoc binary)
//! and generate tonic server + client code into OUT_DIR.
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../api/proto");
    let proto = root.join("msn/guard/v1/guard.proto");
    println!("cargo:rerun-if-changed={}", proto.display());
    let fds = protox::compile([&proto], [&root])?;
    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_fds(fds)?;
    Ok(())
}
