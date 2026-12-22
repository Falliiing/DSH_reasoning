mod scanner;

const NATIVE_ESCAPE: char = '\u{F0800}';
const NATIVE_SURROGATE_BASE: u32 = 0xF0000;
const NATIVE_SURROGATE_END: u32 = 0xF07FF;

fn encode_utf16(input: &[u16]) -> String {
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        let code = input[index];
        if (0xD800..=0xDBFF).contains(&code) {
            let next = input.get(index + 1).copied();
            if let Some(low @ 0xDC00..=0xDFFF) = next {
                let point = 0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                let character = char::from_u32(point).expect("valid surrogate pair");
                if point == NATIVE_ESCAPE as u32
                    || (NATIVE_SURROGATE_BASE..=NATIVE_SURROGATE_END).contains(&point)
                {
                    output.push(NATIVE_ESCAPE);
                }
                output.push(character);
                index += 2;
            } else {
                output.push(char::from_u32(NATIVE_SURROGATE_BASE + code as u32 - 0xD800).unwrap());
                index += 1;
            }
        } else if (0xDC00..=0xDFFF).contains(&code) {
            output.push(char::from_u32(NATIVE_SURROGATE_BASE + code as u32 - 0xD800).unwrap());
            index += 1;
        } else {
            output.push(char::from_u32(code as u32).unwrap());
            index += 1;
        }
    }
    output
}

fn decode_utf16(input: &str) -> Vec<u16> {
    let mut output = Vec::with_capacity(input.len());
    let mut characters = input.chars().peekable();
    while let Some(character) = characters.next() {
        let point = character as u32;
        if character == NATIVE_ESCAPE && characters.peek().is_some() {
            let literal = characters.next().unwrap();
            let mut buffer = [0; 2];
            output.extend_from_slice(literal.encode_utf16(&mut buffer));
        } else if (NATIVE_SURROGATE_BASE..=NATIVE_SURROGATE_END).contains(&point) {
            output.push((0xD800 + point - NATIVE_SURROGATE_BASE) as u16);
        } else {
            let mut buffer = [0; 2];
            output.extend_from_slice(character.encode_utf16(&mut buffer));
        }
    }
    output
}

#[cfg(not(test))]
mod binding {
    use super::{
        decode_utf16, encode_utf16,
        scanner::{self, Scanner},
    };
    use napi::{Env, JsObject, JsString, Result as NapiResult};
    use napi_derive::napi;

    fn create_string(env: &Env, value: &str) -> NapiResult<JsString> {
        env.create_string_utf16(&decode_utf16(value))
    }

    fn create_result(env: &Env, result: scanner::ScanResult) -> NapiResult<JsObject> {
        let mut object = env.create_object()?;
        object.set("safe", create_string(env, &result.safe)?)?;
        if let Some(marker) = result.violation {
            object.set("violation", create_string(env, &marker)?)?;
        }
        object.set("pending", create_string(env, &result.pending)?)?;
        Ok(object)
    }

    #[napi]
    pub struct NativeScanner {
        scanner: Scanner,
    }

    #[napi]
    impl NativeScanner {
        #[napi(constructor)]
        pub fn new(allow_markdown_code: bool, tag_names: Vec<String>) -> Self {
            Self {
                scanner: Scanner::new(allow_markdown_code, tag_names),
            }
        }

        #[napi]
        pub fn push(&mut self, env: Env, text: JsString) -> NapiResult<JsObject> {
            let text = text.into_utf16()?;
            let units = text.as_slice();
            // napi-rs 2 stores the C terminator in as_slice(); as_str() removes it too.
            let units = &units[..units.len().saturating_sub(1)];
            let encoded = encode_utf16(units);
            create_result(&env, self.scanner.push(&encoded))
        }

        #[napi]
        pub fn flush(&mut self, env: Env) -> NapiResult<JsObject> {
            create_result(&env, self.scanner.flush())
        }
    }
}

#[cfg(test)]
mod utf16_tests {
    use super::*;

    #[test]
    fn utf16_round_trip_preserves_unpaired_and_private_characters() {
        let values = [
            vec![0xD800],
            vec![0xDC00],
            vec![0xD83D, 0xDE42],
            vec![0xDB80, 0xDC00],
            vec![0xDB80, 0xDE00],
            vec![0x4E2D, 0xD800, 0x003C, 0xDC00],
        ];
        for value in values {
            let encoded = encode_utf16(&value);
            assert_eq!(decode_utf16(&encoded), value);
        }
    }
}
