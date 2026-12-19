// One EOF-delimited frame per invocation. Only the completion text and allowed
// function names cross this boundary. No HTTP, filesystem or tool execution.
use serde_json::{json, Value};
use std::io::{self, Read};

fn identifier(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn convert(frame: &Value) -> Option<Value> {
    let text = frame["text"].as_str()?.trim();
    let (name, rest) = text
        .strip_prefix("<tool_use> name=\"")?
        .split_once("\" id=\"")?;
    let (id, raw) = rest.split_once("\">")?;
    let args = raw.strip_suffix("</tool_use>")?.trim();
    if !identifier(name)
        || !identifier(id)
        || !frame["names"].as_array()?.iter().any(|v| v == name)
        || args.contains('<')
        || !serde_json::from_str::<Value>(args).ok()?.is_object()
    {
        return None;
    }
    Some(json!({"index":0,"id":id,"type":"function","function":{"name":name,"arguments":args}}))
}

fn main() {
    let mut input = Vec::new();
    let limit = 8 * 1024 * 1024;
    if io::stdin().take(limit + 1).read_to_end(&mut input).is_ok() && input.len() <= limit as usize
    {
        if let Some(call) = serde_json::from_slice(&input)
            .ok()
            .as_ref()
            .and_then(convert)
        {
            println!("{call}");
            return;
        }
    }
    std::process::exit(1);
}
