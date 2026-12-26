//! Offline URI parser tests. No network access is required:
//! `cargo test` only exercises parsing, validation, and masking.

use redrelay::uri::{mask_redrelay_uri, parse_redrelay_uri, parse_redrelay_uri_with_options};
use redrelay::Client;

#[test]
fn parses_basic_redrelay_uri() {
    let parsed = parse_redrelay_uri("redrelay://jrt_secret@redrelay.onrender.com/0").unwrap();
    assert_eq!(parsed.base_url, "https://redrelay.onrender.com");
    assert_eq!(parsed.token.as_deref(), Some("jrt_secret"));
    assert_eq!(parsed.db, 0);
    assert_eq!(parsed.node_id, None);
    assert_eq!(parsed.app, "rust");
    assert_eq!(parsed.consistency, "strong");
}

#[test]
fn parses_node_app_and_consistency() {
    let parsed = parse_redrelay_uri(
        "redrelay://jrt_secret@example.com/3?node=node-1&app=my-app&consistency=fast",
    )
    .unwrap();
    assert_eq!(parsed.db, 3);
    assert_eq!(parsed.node_id.as_deref(), Some("node-1"));
    assert_eq!(parsed.app, "my-app");
    assert_eq!(parsed.consistency, "fast");
}

#[test]
fn empty_path_means_db_zero() {
    let parsed = parse_redrelay_uri("redrelay://jrt_secret@example.com").unwrap();
    assert_eq!(parsed.db, 0);
}

#[test]
fn accepts_db_and_v1_path_forms() {
    let parsed = parse_redrelay_uri("redrelay://jrt_secret@example.com/db/5").unwrap();
    assert_eq!(parsed.db, 5);

    let parsed =
        parse_redrelay_uri("redrelay://jrt_secret@example.com/v1/node-9/db/31").unwrap();
    assert_eq!(parsed.db, 31);
    assert_eq!(parsed.node_id.as_deref(), Some("node-9"));
}

#[test]
fn query_node_wins_over_path_node() {
    let parsed = parse_redrelay_uri(
        "redrelay://jrt_secret@example.com/v1/path-node/db/1?node=query-node",
    )
    .unwrap();
    assert_eq!(parsed.node_id.as_deref(), Some("query-node"));
}

#[test]
fn rejects_db_out_of_range_and_non_numeric() {
    for uri in [
        "redrelay://jrt_secret@example.com/32",
        "redrelay://jrt_secret@example.com/-1",
        "redrelay://jrt_secret@example.com/abc",
        "redrelay://jrt_secret@example.com/db/32",
        "redrelay://jrt_secret@example.com/1/extra",
    ] {
        let error = parse_redrelay_uri(uri).unwrap_err();
        assert_eq!(error.code, "INVALID_URI", "uri: {}", uri);
        assert_eq!(
            error.message, "Redis DB index must be between 0 and 31",
            "uri: {}",
            uri
        );
    }
}

#[test]
fn http_remote_is_blocked_without_insecure_flag() {
    assert!(parse_redrelay_uri("http://jrt_secret@example.com/0").is_err());
    assert!(parse_redrelay_uri("http://jrt_secret@example.com/0?insecure=1").is_ok());
    assert!(parse_redrelay_uri("http://jrt_secret@example.com/0?insecure=true").is_ok());
    assert!(parse_redrelay_uri_with_options("http://jrt_secret@example.com/0", true).is_ok());
}

#[test]
fn http_localhost_is_allowed() {
    for uri in [
        "http://jrt_secret@localhost:8080/0",
        "http://jrt_secret@127.0.0.1:8080/0",
        "http://jrt_secret@[::1]:8080/0",
    ] {
        let parsed = parse_redrelay_uri(uri).unwrap();
        assert!(parsed.base_url.starts_with("http://"), "uri: {}", uri);
    }
}

#[test]
fn redrelays_and_https_normalize_to_https() {
    let parsed = parse_redrelay_uri("redrelays://jrt_secret@example.com/2").unwrap();
    assert_eq!(parsed.base_url, "https://example.com");
    let parsed = parse_redrelay_uri("https://jrt_secret@example.com:8443/2").unwrap();
    assert_eq!(parsed.base_url, "https://example.com:8443");
}

#[test]
fn rejects_unknown_scheme_empty_and_missing_host() {
    assert!(parse_redrelay_uri("redis://jrt_secret@example.com/0").is_err());
    assert!(parse_redrelay_uri("").is_err());
    assert!(parse_redrelay_uri("   ").is_err());
    assert!(parse_redrelay_uri("redrelay://jrt_secret@/0").is_err());
}

#[test]
fn token_can_be_password_and_percent_encoded() {
    let parsed = parse_redrelay_uri("redrelay://user:jrt_secret@example.com/0").unwrap();
    assert_eq!(parsed.token.as_deref(), Some("jrt_secret"));

    let parsed = parse_redrelay_uri("redrelay://jrt%2Fsecret@example.com/0").unwrap();
    assert_eq!(parsed.token.as_deref(), Some("jrt/secret"));
}

#[test]
fn unknown_consistency_falls_back_to_strong() {
    let parsed =
        parse_redrelay_uri("redrelay://jrt_secret@example.com/0?consistency=eventual").unwrap();
    assert_eq!(parsed.consistency, "strong");
}

#[test]
fn mask_hides_the_token() {
    let masked = mask_redrelay_uri("redrelay://jrt_1234567890abcd@example.com/4?node=n1");
    assert_eq!(masked, "redrelay://jrt_1234...abcd@example.com/4?node=n1");
    assert!(!masked.contains("1234567890"));

    let masked = mask_redrelay_uri("redrelay://short@example.com/0");
    assert_eq!(masked, "redrelay://***@example.com/0");

    assert_eq!(mask_redrelay_uri("not a uri"), "redrelay://***");
}

#[test]
fn client_requires_a_token() {
    assert!(Client::new("redrelay://example.com/0").is_err());
    assert!(Client::with_token("").is_err());
    let client = Client::with_token("jrt_secret").unwrap();
    assert_eq!(client.base_url(), "https://redrelay.onrender.com");
    assert_eq!(client.db(), 0);
}

#[test]
fn client_debug_never_prints_the_token() {
    let client = Client::new("redrelay://jrt_supersecret@example.com/1").unwrap();
    let debug = format!("{:?}", client);
    assert!(!debug.contains("jrt_supersecret"));
}
