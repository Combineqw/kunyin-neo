use super::codec::{song_from_json_str, song_to_json_str};
use super::crypto::{
    aes_decrypt, aes_encrypt, compress_msg, decompress_gzip_bytes, decompress_msg, derive_aes_key,
    forgiving_base64_decode, is_gzip_bytes, md5_hex,
};
use super::list::{build_list_data_json, plan_list_data_json, plan_sync_action_json};
use super::rpc::{build_request, classify_incoming, encode_reply_ok};
use serde_json::{json, Value};

#[test]
fn md5_and_base64_match_known_vectors() {
    assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
    assert_eq!(md5_hex(br#"{"a":1}"#), "bb6cb5c68df4652941caf652a366f2d8");
    assert_eq!(derive_aes_key("123456"), "ZTEwYWRjMzk0OWJhNTlhYg==");
    assert_eq!(forgiving_base64_decode("QUJD=REVG"), b"ABC".to_vec());
    assert_eq!(
        forgiving_base64_decode("!!!ZTEwYWRjMzk0OWJhNTlhYg@@@"),
        b"e10adc3949ba59ab".to_vec()
    );
}

#[test]
fn aes_ecb_roundtrip_and_error_codes() {
    let key = derive_aes_key("cdk-1");
    let cipher = aes_encrypt("hello", &key).unwrap();
    assert_eq!(cipher, "NN8nO7PUMIW8v57EHzVPMw==");
    assert_eq!(aes_encrypt("", &key).unwrap(), "nxG4a5us/UQ0QRmQXUtnjg==");
    assert_eq!(aes_decrypt(&cipher, &key).unwrap(), "hello");
    assert_eq!(
        aes_decrypt("", &key).unwrap_err(),
        "error:1C80006B:Provider routines::wrong final block length"
    );
    assert!(aes_decrypt("AAAAAAAAAAAAAAAAAAAAAA==", &key)
        .unwrap_err()
        .contains("bad decrypt"));
    assert_eq!(aes_encrypt("x", "YQ==").unwrap_err(), "Invalid key length");
}

#[test]
fn gzip_compress_roundtrip_and_limit() {
    assert_eq!(compress_msg("short").unwrap(), "short");
    let text = "x".repeat(4000);
    let packed = compress_msg(&text).unwrap();
    assert!(packed.starts_with("cg_"));
    assert_eq!(decompress_msg(&packed).unwrap(), text);
    let huge = "A".repeat(34 * 1024 * 1024);
    let huge_packed = compress_msg(&huge).unwrap();
    assert_eq!(
        decompress_msg(&huge_packed).unwrap_err(),
        "Cannot create a Buffer larger than 33554432 bytes"
    );
    assert!(is_gzip_bytes(b"\x1f\x8b\x08"));
    assert!(!is_gzip_bytes(b"plain"));
    let bad = decompress_gzip_bytes(b"not-a-gzip-stream").unwrap_err();
    assert!(!bad.is_empty());
}

#[test]
fn song_codec_matches_lx_shapes_and_key_order() {
    let wy = r#"{"source":"wy","name":"歌","singer":"人","interval":"03:20","meta":{"songId":"456","_qualitys":{"320k":{"size":"9.5 MB"}}}}"#;
    let decoded = song_from_json_str(wy).unwrap().unwrap();
    let expected = r#"{"type":"wy","id":456,"title":"歌","artist":"人","album":"","cover":"","duration":200000,"qualities":{"320k":{"id":"320k","name":"高品音质 320K","filesize":9961472,"displaySize":"9.5 MB"}}}"#;
    assert_eq!(decoded, expected);
    let encoded = song_to_json_str(&decoded).unwrap();
    assert_eq!(
        encoded,
        r#"{"id":"wy_456","name":"歌","singer":"人","source":"wy","interval":"03:20","meta":{"songId":456,"albumName":"","picUrl":"","_qualitys":{"320k":{"size":"9.5 MB"}},"qualitys":[{"size":"9.5 MB","type":"320k"}]}}"#
    );
}

#[test]
fn song_codec_edge_ids_and_album_id_omission() {
    assert!(
        song_from_json_str(r#"{"source":"wy","name":"a","meta":{"songId":""}}"#)
            .unwrap()
            .is_none()
    );
    assert!(
        song_from_json_str(r#"{"source":"wy","name":"a","meta":{"songId":"1e3"}}"#)
            .unwrap()
            .is_none()
    );
    let kg = song_from_json_str(
        r#"{"source":"kg","name":"k","interval":"01:02:03","meta":{"songId":"0","hash":"F1","_qualitys":{"flac24bit":{"size":"10MB","hash":"F1"}}}}"#,
    )
    .unwrap()
    .unwrap();
    let v: Value = serde_json::from_str(&kg).unwrap();
    assert_eq!(v["duration"], json!(3_723_000));
    assert_eq!(v["allHash"], json!(["F1"]));
    assert!(v.get("albumId").is_none());
    let local = song_to_json_str(r#"{"type":"local","id":1}"#).unwrap();
    assert_eq!(local, "{}");
}

#[test]
fn rpc_frames_and_incoming_classification() {
    let built = build_request("list.sync", 10, r#"[{"a":1}]"#).unwrap();
    let v: Value = serde_json::from_str(&built).unwrap();
    assert_eq!(v["name"], "list.sync__10");
    assert_eq!(
        v["frame"],
        r#"{"name":"list.sync__10","path":["list","sync"],"data":[{"a":1}]}"#
    );
    assert_eq!(
        serde_json::from_str::<Value>(&classify_incoming("not json")).unwrap()["kind"],
        "ignore"
    );
    let req: Value = serde_json::from_str(&classify_incoming(
        r#"{"name":"n1","path":["onListSyncAction"],"data":{"action":"x"}}"#,
    ))
    .unwrap();
    assert_eq!(req["kind"], "request");
    assert_eq!(req["method"], "onListSyncAction");
    assert_eq!(req["args"], json!([{"action":"x"}]));
    let resp: Value =
        serde_json::from_str(&classify_incoming(r#"{"name":"n2","data":null}"#)).unwrap();
    assert_eq!(resp["kind"], "response");
    assert_eq!(resp["error"], Value::Null);
    assert_eq!(
        encode_reply_ok("n2", None).unwrap(),
        r#"{"name":"n2","error":null,"data":null}"#
    );
}

fn lx_wy(id: i64) -> Value {
    json!({
        "source": "wy",
        "name": format!("s{id}"),
        "singer": "a",
        "interval": "00:01",
        "meta": { "songId": id }
    })
}

fn music_wy(id: i64) -> Value {
    json!({
        "type": "wy",
        "id": id,
        "title": format!("s{id}"),
        "artist": "a",
        "album": "",
        "cover": "",
        "duration": 1000,
        "qualities": {}
    })
}

#[test]
fn list_plan_replace_order_and_local_retention() {
    let payload = json!({
        "defaultList": [], "loveList": [],
        "userList": [{ "id": "remote-list", "name": "Synced", "list": [lx_wy(3), lx_wy(4), lx_wy(3), lx_wy(1)] }]
    });
    let input = json!({
        "payload": payload,
        "removeMissing": true,
        "now": 1000.0,
        "trialPid": 1,
        "favPid": 2,
        "playlists": [
            { "id": 3, "name": "Synced", "remoteSource": "lx", "remoteId": "remote-list", "isSystem": false }
        ],
        "songsRaw": {
            "3": [
                { "songJson": "{\"type\":\"wy\",\"id\":1,\"title\":\"1\"}", "addedAt": 1, "position": 0 },
                { "songJson": "{\"type\":\"local\",\"id\":9,\"filePath\":\"x.mp3\"}", "addedAt": 2, "position": 1 },
                { "songJson": "{\"type\":\"wy\",\"id\":2,\"title\":\"2\"}", "addedAt": 3, "position": 2 }
            ]
        }
    })
    .to_string();
    let planned: Value = serde_json::from_str(&plan_list_data_json(&input).unwrap()).unwrap();
    let ops = planned["ops"].as_array().unwrap();
    // wy_2 is syncable and absent -> removed; local id 9 is unrepresentable -> retained.
    let remove_ids: Vec<Value> = ops
        .iter()
        .filter(|op| op["op"] == "removeSong")
        .map(|op| op["songId"].clone())
        .collect();
    assert_eq!(remove_ids, vec![json!(2)]);
    let reorder = ops.last().unwrap();
    assert_eq!(reorder["op"], "reorderPlaylist");
    let ordered = reorder["ordered"].as_array().unwrap();
    assert_eq!(ordered.len(), 3);
    assert_eq!(ordered[0]["id"], json!(3));
    assert_eq!(ordered[1]["id"], json!(4));
    assert_eq!(ordered[2]["id"], json!(1));
}

#[test]
fn build_list_data_assigns_local_remote_ids() {
    let input = json!({
        "playlists": [
            { "id": 1, "name": "试听", "isSystem": true, "systemKind": "trial" },
            { "id": 5, "name": "自建", "isSystem": false, "createdAt": 42 }
        ],
        "songsByPlaylist": { "1": [music_wy(7)] }
    })
    .to_string();
    let out: Value = serde_json::from_str(&build_list_data_json(&input).unwrap()).unwrap();
    assert_eq!(out["data"]["defaultList"][0]["id"], "wy_7");
    assert_eq!(out["data"]["userList"][0]["id"], "local_5");
    assert_eq!(out["remoteAssignments"][0]["playlistId"], json!(5));
}

#[test]
fn plan_action_remove_and_unknown_kind() {
    let unknown = json!({ "action": "not-a-kind", "data": {} }).to_string();
    let planned: Value = serde_json::from_str(&plan_sync_action_json(&unknown).unwrap()).unwrap();
    assert_eq!(planned["handled"], true);
    assert_eq!(planned["ops"].as_array().unwrap().len(), 0);

    let remove = json!({
        "action": "list_music_remove", "data": { "listId": "love", "ids": ["wy_2"] },
        "now": 10,
        "trialPid": 1,
        "favPid": 2,
        "playlists": [{ "id": 2, "name": "fav", "isSystem": true, "systemKind": "favorites" }],
        "songsRaw": {
            "2": [{ "songJson": "{\"type\":\"wy\",\"id\":2,\"title\":\"s2\"}", "addedAt": 1, "position": 0 }]
        }
    })
    .to_string();
    let planned: Value = serde_json::from_str(&plan_sync_action_json(&remove).unwrap()).unwrap();
    assert_eq!(planned["ops"][0]["op"], "removeSong");
    assert_eq!(planned["ops"][0]["playlist"], json!(2));
}

#[test]
fn rpc_path_segments_join_with_dots_not_commas() {
    let raw = r#"{"name":"n","path":["onListSyncAction"],"data":{"x":1}}"#;
    let v: Value = serde_json::from_str(&classify_incoming(raw)).unwrap();
    assert_eq!(v["method"], "onListSyncAction");
    let multi = r#"{"name":"n","path":["a","b","c"]}"#;
    let v2: Value = serde_json::from_str(&classify_incoming(multi)).unwrap();
    assert_eq!(v2["method"], "a.b.c");
}
