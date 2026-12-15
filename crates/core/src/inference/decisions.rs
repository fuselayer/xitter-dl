//! OpenAI Decisions requests and named, typed answers.
use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::{
    category_instructions, outcome_from, Outcome, Plan, CATEGORY_QUESTION, FIT_LEVELS, FIT_QUESTION,
};
use crate::error::{Error, Result};

pub(super) fn body(
    model: &str,
    plan: &Plan,
    criteria: &BTreeMap<String, String>,
    image: Option<(&str, &str)>,
    fallback: Option<&str>,
) -> Value {
    let (Plan::Text { state } | Plan::Image { state, .. }) = plan;
    let input = match (plan, image) {
        (Plan::Image { .. }, Some((format, data))) => {
            let mime = if format == "jpg" { "jpeg" } else { format };
            json!([{"role": "user", "content": [
                {"type": "input_text", "text": state},
                {"type": "input_image", "image_url": format!("data:image/{mime};base64,{data}")}
            ]}])
        }
        _ => json!(state),
    };
    let choices: Vec<_> = criteria
        .iter()
        .map(|(name, description)| json!({"value": name, "description": description}))
        .collect();
    // Questions are evaluated independently. Give the fit question its own
    // folder context so it can be answered in the same request.
    let topics: Vec<_> = criteria
        .iter()
        .filter(|(name, _)| Some(name.as_str()) != fallback)
        .map(|(_, description)| description.as_str())
        .collect();
    let fit = format!("How central is the best matching folder topic to this post? Use the lowest level if none fit. Folder topics:\n{}", topics.join("\n"));
    let levels: Vec<_> = ["Passing", "Related", "Main subject"]
        .iter()
        .zip(FIT_LEVELS)
        .map(|(label, description)| json!({"label": label, "description": description}))
        .collect();
    json!({
        "model": model, "input": input,
        "questions": [
            {"name": CATEGORY_QUESTION, "type": "choice", "instructions": category_instructions(fallback), "choices": choices},
            {"name": FIT_QUESTION, "type": "score", "instructions": fit, "levels": levels}
        ]
    })
}

pub(super) fn probe(model: &str) -> Value {
    json!({
        "model": model, "input": "This is a test message.",
        "questions": [{"type": "predicate", "name": "test", "instructions": "Is this a test message?"}]
    })
}

fn answer<'a>(value: &'a Value, name: &str, kind: &str) -> Option<&'a Value> {
    value["answers"]
        .as_array()?
        .iter()
        .find(|a| a["name"] == name && a["type"] == kind)
}

pub(super) fn probe_probability(value: &Value) -> Result<f64> {
    answer(value, "test", "predicate")
        .and_then(|a| a["probability"].as_f64())
        .ok_or_else(|| Error::Network("OpenAI did not return a test probability".into()))
}

pub(super) fn parse(value: &Value, criteria: &BTreeMap<String, String>) -> Result<Outcome> {
    let category = answer(value, CATEGORY_QUESTION, "choice")
        .ok_or_else(|| Error::Network("OpenAI returned no folder choice for this post".into()))?;
    let probabilities = category["probabilities"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p["value"].as_str()?.to_owned(), p["probability"].as_f64()?)))
        .collect();
    let score = answer(value, FIT_QUESTION, "score").and_then(|a| a["score"].as_f64());
    outcome_from(value, criteria, category, score, probabilities)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inference::ProviderConfig;

    #[test]
    fn decisions_uses_named_choices_and_inline_image_content() {
        let config = ProviderConfig::preset("openai").unwrap();
        assert_eq!(config.endpoint(), "https://api.openai.com/v1/decisions");
        let folders = BTreeMap::from([
            ("Books".into(), "Books — reading notes".into()),
            ("Unsorted".into(), "Unsorted".into()),
        ]);
        let plan = Plan::Image {
            state: "My reading list".into(),
            placeholder: "photo".into(),
        };
        let body = body(
            &config.model,
            &plan,
            &folders,
            Some(("jpg", "YWJj")),
            Some("Unsorted"),
        );
        assert_eq!(
            body["input"][0]["content"][1]["image_url"],
            "data:image/jpeg;base64,YWJj"
        );
        assert_eq!(body["questions"][0]["choices"][0]["value"], "Books");
        assert_eq!(body["questions"][1]["levels"].as_array().unwrap().len(), 3);
        let reply = json!({"model":"gpt-6-luna","answers":[
            {"name":"fit","type":"score","score":1.8},
            {"name":"category","type":"choice","choice":"Books","confidence":0.86,
             "probabilities":[{"value":"Books","probability":0.9}]}
        ], "usage":{"input_tokens":124,"output_tokens":0}});
        let outcome = parse(&reply, &folders).unwrap();
        assert_eq!(outcome.choice, "Books");
        assert_eq!(outcome.probabilities["Books"], 0.9);
        assert_eq!(outcome.score, Some(1.8));
        assert_eq!(outcome.input_tokens, 124);
        assert!(parse(&reply, &BTreeMap::new()).is_err());
    }

    #[test]
    fn probe_and_refusal_are_distinct_from_a_classification() {
        let probe = probe("gpt-6-luna");
        assert_eq!(probe["questions"][0]["type"], "predicate");
        let reply = json!({"answers":[{"name":"test","type":"predicate","probability":1.0}]});
        assert_eq!(probe_probability(&reply).unwrap(), 1.0);
        let refusal = json!({"answers":[{"name":"category","type":"refusal"}]});
        assert!(parse(&refusal, &BTreeMap::new()).is_err());
        assert!(probe_probability(&refusal).is_err());
    }
}
