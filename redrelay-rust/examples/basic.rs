//! Basic RedRelay Rust SDK example.
//!
//! Run with a real URI in the environment:
//!
//! ```text
//! REDRELAY_URI=redrelay://<token>@redrelay.onrender.com/0 cargo run --example basic
//! ```

use redrelay::{Client, SetOptions};
use serde_json::json;
use std::time::Duration;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::from_env()?.timeout(Duration::from_secs(5));

    println!("PING -> {:?}", client.ping()?);

    client.set_with_options(
        "hello",
        "world",
        SetOptions {
            ex: Some(60),
            ..SetOptions::default()
        },
    )?;
    println!("GET hello -> {:?}", client.get("hello")?);
    println!("TTL hello -> {:?}", client.ttl("hello")?);

    println!("INCR counter -> {:?}", client.incr("counter")?);

    // Raw command escape hatch for anything without a helper.
    println!(
        "raw TYPE hello -> {:?}",
        client.cmd(&[json!("TYPE"), json!("hello")])?
    );

    // Pipeline: several commands in one request.
    let results = client.pipeline(&[
        vec![json!("SET"), json!("a"), json!("1")],
        vec![json!("SET"), json!("b"), json!("2")],
        vec![json!("MGET"), json!("a"), json!("b")],
    ])?;
    println!("pipeline -> {:?}", results);

    // multi() is the atomic variant (X-Redis-Atomic: true).
    let results = client.multi(&[
        vec![json!("INCR"), json!("counter")],
        vec![json!("INCR"), json!("counter")],
    ])?;
    println!("multi -> {:?}", results);

    Ok(())
}
