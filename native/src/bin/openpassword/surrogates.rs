//! JavaScript keeps an unpaired UTF-16 surrogate in a string and writes it as a `\uDxxx` escape, which serde_json
//! refuses. Offline classification only compares a schema name, so each such escape is read as U+FFFD instead.
//! Standard library only, so it can be tested alone: `rustc --edition 2021 --test surrogates.rs`.
use std::borrow::Cow;

fn unit(json: &[u8], at: usize) -> Option<u16> {
    let escape = json.get(at..at + 6)?;
    if &escape[..2] != b"\\u" || !escape[2..].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()
}

/// The same JSON text with every unpaired surrogate escape replaced. Other text is unchanged, valid JSON or not.
pub fn without_lone_surrogates(json: &str) -> Cow<'_, str> {
    let bytes = json.as_bytes();
    let mut lone = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match unit(bytes, at) {
            Some(0xD800..=0xDBFF) if matches!(unit(bytes, at + 6), Some(0xDC00..=0xDFFF)) => {
                at += 12
            }
            Some(0xD800..=0xDFFF) => {
                lone.push(at);
                at += 6;
            }
            // Any other escape, taken whole so that an escaped backslash does not start a new one.
            _ => at += 2,
        }
    }
    if lone.is_empty() {
        return Cow::Borrowed(json);
    }
    let mut out = json.to_owned();
    for at in lone {
        out.replace_range(at..at + 6, "\\ufffd");
    }
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::without_lone_surrogates as read;

    #[test]
    fn replaces_only_unpaired_surrogates() {
        for (from, to) in [
            (r#""\ud800""#, r#""\ufffd""#),
            (r#""\uDFFFx""#, r#""\ufffdx""#),
            (r#""\udc00\ud800""#, r#""\ufffd\ufffd""#),
            (r#""\ud800\ud83d\ude00""#, r#""\ufffd\ud83d\ude00""#),
            (r#""\\\ud800""#, r#""\\\ufffd""#),
        ] {
            assert_eq!(read(from), to, "{from}");
        }
    }

    #[test]
    fn leaves_other_text_alone() {
        for text in [
            r#""\ud83d\ude00""#,
            r#""\\ud800""#,
            r#""é\n\u0041""#,
            r#""\ud8"#,
            "\"\\",
        ] {
            assert_eq!(read(text), text);
        }
    }
}
