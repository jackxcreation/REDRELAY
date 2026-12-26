//! Compatibility stub (BETA).
//!
//! There is no `redis`-crate compatibility layer yet: this SDK does
//! not implement the `redis` crate's `ConnectionLike` /
//! `Commands` traits, and it is synchronous HTTP, not RESP.
//!
//! Until a compat layer exists, map redis-crate style calls onto the
//! helpers or the raw `cmd()` escape hatch, for example:
//!
//! | redis crate style              | RedRelay Rust SDK                              |
//! |--------------------------------|------------------------------------------------|
//! | `con.get::<_, String>("k")`    | `client.get("k")?`                             |
//! | `con.set("k", "v")`            | `client.set("k", "v")?`                        |
//! | `redis::cmd("INCR").arg("n")`  | `client.cmd(&[json!("INCR"), json!("n")])?`    |
//! | `redis::pipe()`                | `client.pipeline(&[...])?` / `client.multi(..)`|
//!
//! This example intentionally makes no network calls; it only shows
//! that a client can be constructed and inspected offline.

use redrelay::{mask_redrelay_uri, Client};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Placeholder token: construction and masking are offline.
    let uri = "redrelay://jrt_placeholder@redrelay.onrender.com/0?app=compat-example";
    let client = Client::new(uri)?;
    println!("compat stub: no redis-crate trait layer yet (BETA)");
    println!("masked uri: {}", mask_redrelay_uri(uri));
    println!("client: {:?}", client);
    println!("use client.cmd(...) / helpers instead; see README.md");
    Ok(())
}
