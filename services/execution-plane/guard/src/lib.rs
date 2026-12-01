//! MSN guard: security & parsing core (docs/03 §8, docs/06 §7). Pure, deterministic, fail-closed.
pub mod entropy;
pub mod glob;
pub mod protected;
pub mod credentials;
pub mod diff;
pub mod egress;
pub mod secrets;
pub mod service;
pub mod shell;

/// Generated protobuf / tonic code for `msn.guard.v1`.
#[allow(clippy::result_large_err)] // tonic::Status is the trait's error type
pub mod pb {
    tonic::include_proto!("msn.guard.v1");
}
