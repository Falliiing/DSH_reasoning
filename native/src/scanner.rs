#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ScanResult {
    pub safe: String,
    pub violation: Option<String>,
    pub pending: String,
}

#[derive(Debug, Clone, Copy)]
struct Fence {
    byte: u8,
    length: usize,
    opening: bool,
    closing: bool,
}

#[derive(Debug)]
pub struct Scanner {
    allow_markdown_code: bool,
    tag_names: Vec<String>,
    pending: String,
    fence: Option<Fence>,
    indent: u8,
    inline_ticks: usize,
    failed: bool,
}

enum Match {
    End(usize),
    Hold,
    None,
}

impl Scanner {
    pub fn new(allow_markdown_code: bool, tag_names: Vec<String>) -> Self {
        Self {
            allow_markdown_code,
            tag_names,
            pending: String::new(),
            fence: None,
            indent: 0,
            inline_ticks: 0,
            failed: false,
        }
    }

    pub fn push(&mut self, text: &str) -> ScanResult {
        self.process(text, false)
    }

    pub fn flush(&mut self) -> ScanResult {
        self.process("", true)
    }

    fn process(&mut self, text: &str, final_chunk: bool) -> ScanResult {
        let mut combined;
        let source = if self.pending.is_empty() {
            text
        } else {
            combined = std::mem::take(&mut self.pending);
            combined.push_str(text);
            &combined
        };

        if self.failed || source.is_empty() {
            return ScanResult::default();
        }

        // Slices are only taken at ASCII delimiters or the end of the input.
        let bytes = source.as_bytes();
        let mut index = 0;

        macro_rules! hold {
            () => {{
                self.pending = source[index..].to_owned();
                return ScanResult {
                    safe: source[..index].to_owned(),
                    pending: self.pending.clone(),
                    violation: None,
                };
            }};
        }

        while index < bytes.len() {
            let byte = bytes[index];

            if self.allow_markdown_code {
                if matches!(byte, b'\r' | b'\n') {
                    if let Some(fence) = &mut self.fence {
                        if fence.closing {
                            self.fence = None;
                        } else {
                            fence.opening = false;
                        }
                    }
                    self.indent = 0;
                    self.inline_ticks = 0;
                    index += 1;
                    continue;
                }
                if self.indent < 4 && byte == b' ' {
                    self.indent += 1;
                    index += 1;
                    continue;
                }
                if let Some(fence) = &mut self.fence {
                    if fence.opening && byte == b'`' && fence.byte == b'`' {
                        let count = run_length(bytes, index, byte);
                        if !final_chunk && index + count == bytes.len() {
                            hold!();
                        }
                        self.fence = None;
                        index += count;
                    } else if self.indent < 4 && byte == fence.byte {
                        let count = run_length(bytes, index, byte);
                        if !final_chunk && index + count == bytes.len() {
                            hold!();
                        }
                        fence.closing = count >= fence.length;
                        index += count;
                    } else {
                        if !matches!(byte, b' ' | b'\t') {
                            fence.closing = false;
                        }
                        index += 1;
                    }
                    self.indent = 4;
                    continue;
                }

                if byte == b'`' || (byte == b'~' && self.indent < 4) {
                    let count = run_length(bytes, index, byte);
                    if !final_chunk && index + count == bytes.len() {
                        hold!();
                    }
                    if self.inline_ticks != 0 {
                        if count == self.inline_ticks {
                            self.inline_ticks = 0;
                        }
                    } else if count >= 3 && self.indent < 4 {
                        self.fence = Some(Fence {
                            byte,
                            length: count,
                            opening: true,
                            closing: false,
                        });
                    } else if byte == b'`' {
                        self.inline_ticks = count;
                    }
                    self.indent = 4;
                    index += count;
                    continue;
                }

                if self.inline_ticks == 0 && byte == b'\\' {
                    if !final_chunk && index + 1 == bytes.len() {
                        hold!();
                    }
                    self.indent = 4;
                    index += if matches!(bytes.get(index + 1), Some(b'\\' | b'<' | b'`' | b'~')) {
                        2
                    } else {
                        1
                    };
                    continue;
                }
                self.indent = 4;
            }

            if byte == b'<' {
                match match_tag(source, index, &self.tag_names, final_chunk) {
                    Match::Hold => hold!(),
                    Match::End(end) => {
                        if self.inline_ticks != 0 {
                            match inline_close(bytes, index, self.inline_ticks, final_chunk) {
                                Match::Hold => hold!(),
                                Match::End(close) => {
                                    self.inline_ticks = 0;
                                    index = close;
                                    continue;
                                }
                                Match::None => {}
                            }
                        }
                        self.failed = true;
                        return ScanResult {
                            safe: source[..index].to_owned(),
                            violation: Some(source[index..end].to_owned()),
                            pending: String::new(),
                        };
                    }
                    Match::None => {}
                }
            }
            index += 1;
        }
        ScanResult {
            safe: source.to_owned(),
            ..ScanResult::default()
        }
    }
}

fn run_length(bytes: &[u8], index: usize, byte: u8) -> usize {
    let mut end = index;
    while end < bytes.len() && bytes[end] == byte {
        end += 1;
    }
    end - index
}

// Keep the marker grammar in sync with lib/tag-scanner.js. Only hold an
// incomplete name if the continuation could still match a configured tag.
fn match_tag(source: &str, index: usize, names: &[String], final_chunk: bool) -> Match {
    let bytes = source.as_bytes();
    let mut start = skip_js_whitespace(source, index + 1);
    if bytes.get(start) == Some(&b'/') {
        start = skip_js_whitespace(source, start + 1);
    }
    let mut end = start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-'))
    {
        end += 1;
    }
    let token = &source[start..end];
    if !final_chunk
        && end == bytes.len()
        && names.iter().any(|name| {
            name.get(..token.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(token))
        })
    {
        return Match::Hold;
    }
    if !names.iter().any(|name| name.eq_ignore_ascii_case(token)) {
        return Match::None;
    }
    let close = skip_js_whitespace(source, end);
    if source[end..close].contains(['\r', '\n']) {
        return Match::End(end);
    }
    if bytes.get(close) == Some(&b'>') {
        return Match::End(close + 1);
    }
    if close == bytes.len() {
        return if final_chunk {
            Match::End(close)
        } else {
            Match::Hold
        };
    }
    Match::None
}

fn inline_close(bytes: &[u8], mut index: usize, ticks: usize, final_chunk: bool) -> Match {
    while index < bytes.len() {
        match bytes[index] {
            b'\r' | b'\n' => return Match::None,
            b'`' => {
                let count = run_length(bytes, index, b'`');
                index += count;
                if !final_chunk && index == bytes.len() {
                    return Match::Hold;
                }
                if count == ticks {
                    return Match::End(index);
                }
            }
            _ => index += 1,
        }
    }
    if final_chunk {
        Match::None
    } else {
        Match::Hold
    }
}

fn skip_js_whitespace(source: &str, mut index: usize) -> usize {
    while index < source.len() {
        let character = source[index..].chars().next().expect("valid boundary");
        if !is_js_whitespace(character) {
            break;
        }
        index += character.len_utf8();
    }
    index
}

fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            | '\u{2001}'
            | '\u{2002}'
            | '\u{2003}'
            | '\u{2004}'
            | '\u{2005}'
            | '\u{2006}'
            | '\u{2007}'
            | '\u{2008}'
            | '\u{2009}'
            | '\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names() -> Vec<String> {
        ["reasoning", "thinking", "think"].map(String::from).into()
    }

    fn scan(chunks: &[&str]) -> ScanResult {
        let mut scanner = Scanner::new(true, names());
        let mut safe = String::new();
        for chunk in chunks {
            let result = scanner.push(chunk);
            safe.push_str(&result.safe);
            if let Some(marker) = result.violation {
                return ScanResult {
                    safe,
                    violation: Some(marker),
                    pending: result.pending,
                };
            }
        }
        let result = scanner.flush();
        safe.push_str(&result.safe);
        ScanResult {
            safe,
            violation: result.violation,
            pending: result.pending,
        }
    }

    #[test]
    fn detects_all_markers_and_prefixes() {
        for marker in [
            "<think>",
            "</think>",
            "<thinking>",
            "</reasoning>",
            "< think >",
        ] {
            let value = format!("before{marker}after");
            let result = scan(&[&value]);
            assert_eq!(result.safe, "before");
            assert_eq!(result.violation.as_deref(), Some(marker));
        }
    }

    #[test]
    fn detects_every_split_boundary() {
        let value = "before<think>draft";
        for split in 0..=value.len() {
            let result = scan(&[&value[..split], &value[split..]]);
            assert_eq!(result.safe, "before", "split {split}");
            assert!(result.violation.is_some(), "split {split}");
        }
    }

    #[test]
    fn permits_code_escaped_and_xml_text() {
        for value in [
            "```xml\n<think>example</think>\n```",
            "~~~text\n</think>\n~~~",
            "Use `<think>` as an example.",
            "\\<think>",
            "<div>ok</div>",
            "2 < 3 and 5 > 4",
        ] {
            let result = scan(&[value]);
            assert_eq!(result.safe, value);
            assert_eq!(result.violation, None);
        }
    }

    #[test]
    fn detects_truncated_full_tag_only() {
        let leaked = scan(&["safe<think"]);
        assert_eq!(leaked.safe, "safe");
        assert_eq!(leaked.violation.as_deref(), Some("<think"));

        let ordinary = scan(&["safe<thi"]);
        assert_eq!(ordinary.safe, "safe<thi");
        assert_eq!(ordinary.violation, None);
    }

    #[test]
    fn supports_javascript_whitespace_and_unicode_content() {
        let leaked = scan(&["答案🙂<\u{2003}think\u{feff}>draft"]);
        assert_eq!(leaked.safe, "答案🙂");
        assert!(leaked.violation.is_some());

        let clean = scan(&["代码🙂 <div>"]);
        assert_eq!(clean.safe, "代码🙂 <div>");
    }

    #[test]
    fn holds_and_flushes_benign_partial_text() {
        let mut scanner = Scanner::new(true, names());
        let first = scanner.push("2 <");
        assert_eq!(first.safe, "2 ");
        assert_eq!(first.pending, "<");
        let flushed = scanner.flush();
        assert_eq!(flushed.safe, "<");
        assert_eq!(flushed.violation, None);
    }

    #[test]
    fn holds_only_matching_tag_prefixes() {
        let mut scanner = Scanner::new(true, vec!["r1-think_a".to_owned()]);
        assert_eq!(scanner.push("x < y").safe, "x < y");
        assert_eq!(scanner.push("<r1-").pending, "<r1-");
        assert_eq!(scanner.push("THINK_").pending, "<r1-THINK_");
        let result = scanner.push("A>private");
        assert_eq!(result.violation.as_deref(), Some("<r1-THINK_A>"));
        assert!(result.safe.is_empty());
    }

    #[test]
    fn stops_truncated_tags_and_stray_inline_ticks() {
        for value in [
            "<think\nprivate",
            "`bad\n<think>private",
            "`bad <think>private",
        ] {
            let result = scan(&[value]);
            assert!(result.violation.is_some());
            assert!(!result.safe.contains("private"));
        }
        assert!(scan(&["`<think>", "`"]).violation.is_none());
    }

    #[test]
    fn fence_closers_must_occupy_the_whole_line() {
        let example = "```txt\nvalue ```\n<think>\n``` text\n</think>\n ```\n";
        let result = scan(&[example, "<think>private"]);
        assert_eq!(result.safe, example);
        assert_eq!(result.violation.as_deref(), Some("<think>"));
    }
}
