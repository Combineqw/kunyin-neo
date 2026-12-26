//! Sync protocol crypto / hashing / gzip helpers (port of sync/crypto.ts).
//!
//! AES-128-ECB with PKCS#7 padding, MD5 hex digests and base64 strings match
//! Node's `node:crypto` / `node:zlib` behavior, including Node's forgiving
//! base64 decoding and the 32 MiB inflated-size ceiling.

use std::io::{Read, Write};

use aes::cipher::{generic_array::GenericArray, BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

pub const COMPRESS_PREFIX: &str = "cg_";
pub const COMPRESS_THRESH: usize = 1024;
pub const MAX_INFLATED_BYTES: usize = 32 * 1024 * 1024;

const TOO_LARGE_MESSAGE: &str = "Cannot create a Buffer larger than 33554432 bytes";
const BAD_DECRYPT_MESSAGE: &str = "error:1C800064:Provider routines::bad decrypt";
const BAD_LENGTH_MESSAGE: &str = "error:1C80006B:Provider routines::wrong final block length";

/// `Buffer.from(text, 'base64')`: ignores non-alphabet bytes, supports url-safe
/// `-`/`_`, stops at the first `=`, and reads the low byte of each UTF-16 unit.
pub fn forgiving_base64_decode(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len().saturating_mul(3) / 4);
    let mut pending = 0_u32;
    let mut count = 0_u32;
    for unit in text.encode_utf16() {
        let byte = unit as u8;
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        pending = (pending << 6) | u32::from(digit);
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push(((pending >> count) & 0xff) as u8);
            pending &= (1 << count) - 1;
        }
    }
    bytes
}

pub fn base64_encode(bytes: &[u8]) -> String {
    BASE64_STANDARD.encode(bytes)
}

pub fn md5_hex(data: &[u8]) -> String {
    format!("{:x}", md5::compute(data))
}

/// md5(password) hex -> first 16 ascii chars -> base64.
pub fn derive_aes_key(password: &str) -> String {
    let hex = md5_hex(password.as_bytes());
    base64_encode(&hex.as_bytes()[..16])
}

fn ecb_cipher(key_b64: &str) -> Result<Aes128, String> {
    let key = forgiving_base64_decode(key_b64);
    Aes128::new_from_slice(&key).map_err(|_| "Invalid key length".to_string())
}

pub fn aes_encrypt(plain: &str, key_b64: &str) -> Result<String, String> {
    let cipher = ecb_cipher(key_b64)?;
    let mut data = plain.as_bytes().to_vec();
    let pad = 16 - (data.len() % 16);
    data.resize(data.len() + pad, pad as u8);
    for block in data.as_chunks_mut::<16>().0 {
        cipher.encrypt_block(GenericArray::from_mut_slice(block));
    }
    Ok(base64_encode(&data))
}

pub fn aes_decrypt(cipher_b64: &str, key_b64: &str) -> Result<String, String> {
    let cipher = ecb_cipher(key_b64)?;
    let mut data = forgiving_base64_decode(cipher_b64);
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return Err(BAD_LENGTH_MESSAGE.to_string());
    }
    for block in data.as_chunks_mut::<16>().0 {
        cipher.decrypt_block(GenericArray::from_mut_slice(block));
    }
    let pad = *data.last().unwrap_or(&0) as usize;
    if pad == 0 || pad > 16 || data.len() < pad {
        return Err(BAD_DECRYPT_MESSAGE.to_string());
    }
    let start = data.len() - pad;
    if data[start..].iter().any(|byte| *byte as usize != pad) {
        return Err(BAD_DECRYPT_MESSAGE.to_string());
    }
    data.truncate(start);
    Ok(String::from_utf8_lossy(&data).into_owned())
}

pub fn md5_of_json_text(json_text: &str) -> String {
    md5_hex(json_text.as_bytes())
}

fn gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(bytes)
        .map_err(|error| format!("gzip failed: {error}"))?;
    let mut out = encoder
        .finish()
        .map_err(|error| format!("gzip failed: {error}"))?;
    // Match Node's zlib gzip header OS byte (0x0a = Unix) in place of 0xff.
    if out.len() > 9 {
        out[9] = 0x0a;
    }
    Ok(out)
}

fn gunzip_bounded(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(bytes);
    let mut out = Vec::new();
    let limit = (MAX_INFLATED_BYTES + 1) as u64;
    let read_result = decoder.by_ref().take(limit).read_to_end(&mut out);
    match read_result {
        Ok(_) if out.len() > MAX_INFLATED_BYTES => Err(TOO_LARGE_MESSAGE.to_string()),
        Ok(_) => {
            // Drain remaining header/trailer state to surface trailing CRC/ISIZE errors.
            let mut tail = [0_u8; 4096];
            loop {
                match decoder.read(&mut tail) {
                    Ok(0) => break,
                    Ok(n) => {
                        let _ = n;
                    }
                    Err(error) => return Err(format!("incorrect data check: {error}")),
                }
            }
            Ok(out)
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn compress_msg(msg: &str) -> Result<String, String> {
    let bytes = msg.as_bytes();
    if bytes.len() <= COMPRESS_THRESH {
        return Ok(msg.to_owned());
    }
    Ok(format!(
        "{COMPRESS_PREFIX}{}",
        base64_encode(&gzip_compress(bytes)?)
    ))
}

pub fn decompress_msg(msg: &str) -> Result<String, String> {
    let Some(rest) = msg.strip_prefix(COMPRESS_PREFIX) else {
        return Ok(msg.to_owned());
    };
    let raw = forgiving_base64_decode(rest);
    let plain = gunzip_bounded(&raw)?;
    Ok(String::from_utf8_lossy(&plain).into_owned())
}

pub fn decompress_gzip_bytes(data: &[u8]) -> Result<String, String> {
    let plain = gunzip_bounded(data)?;
    Ok(String::from_utf8_lossy(&plain).into_owned())
}

pub fn is_gzip_bytes(data: &[u8]) -> bool {
    data.len() >= 2 && data[0] == 0x1f && data[1] == 0x8b
}
