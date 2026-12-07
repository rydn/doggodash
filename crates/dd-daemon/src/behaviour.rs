//! `behaviour.score`: scores Node's behaviour windows with the loaded behaviour head
//! ([`dd_vision::embed::behaviour`]) on the `dd-behaviour` thread, never on the hub or a frame
//! thread. One request is in flight at a time; another one meanwhile is answered `busy` (Node
//! retries). Without a head every request is answered `no_head`, and a request over
//! [`MAX_BEHAVIOUR_WINDOWS`] is `invalid`.
//!
//! A `null` step (no sample at that step) is skipped: the head's GRU runs over the present steps,
//! exactly as it was trained (`tools/behaviour-head/head.py`). A window whose present steps are not
//! `windowSteps - 1..=windowSteps`, or with a malformed step, gets `scores: null`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;

use dd_vision::embed::EmbedderInfo;
use dd_vision::embed::behaviour::{
    BehaviourConfig, BehaviourError, BehaviourHead, BehaviourInputs, WindowStep,
};
use dd_vision::embed::decode_vector;
use tokio::sync::mpsc;

use crate::config::ModelConfig;
use crate::protocol::{
    BehaviourHeadInfo, BehaviourResult, BehaviourScore, BehaviourStatus, BehaviourWindowResult,
    DaemonMessage, MAX_BEHAVIOUR_STEPS, MAX_BEHAVIOUR_WINDOWS, ModelInfo,
};
use crate::server::HubIn;

/// Loads the behaviour head of `config`, refusing one trained on another embedder or pose model
/// than the loaded ones (`pose`: the loaded pose model, `None` without one).
pub fn load_head(
    config: &ModelConfig,
    embedder: &EmbedderInfo,
    pose: Option<&ModelInfo>,
) -> Result<BehaviourHead, BehaviourError> {
    BehaviourHead::load(
        &BehaviourConfig {
            path: config.path.clone(),
            sha256: config.sha256.clone(),
        },
        BehaviourInputs {
            embedding: (&embedder.name, &embedder.sha256),
            pose: pose.map(|p| (p.name.as_str(), p.sha256.as_str())),
        },
    )
}

/// `hello.behaviourHead` of a loaded head.
pub fn head_info(head: &BehaviourHead) -> BehaviourHeadInfo {
    let info = head.info();
    BehaviourHeadInfo {
        version: info.version,
        sha256: info.sha256.clone(),
        classes: info.classes.clone(),
        window_steps: info.window_steps,
        step_hz: info.step_hz,
    }
}

/// A reply without results.
pub fn refuse(
    request: &BehaviourScore,
    status: BehaviourStatus,
    reason: String,
) -> BehaviourResult {
    BehaviourResult {
        request_id: request.request_id.clone(),
        status,
        reason: Some(reason),
        head_sha256: None,
        results: Vec::new(),
    }
}

/// The reply when the request itself is malformed, `None` when it may be scored.
pub fn check(request: &BehaviourScore) -> Option<BehaviourResult> {
    (request.windows.len() > MAX_BEHAVIOUR_WINDOWS).then(|| {
        refuse(
            request,
            BehaviourStatus::Invalid,
            format!(
                "{} windows, at most {MAX_BEHAVIOUR_WINDOWS}",
                request.windows.len()
            ),
        )
    })
}

/// Scores every window of `request` (in request order). Pure; runs on the worker thread.
pub fn score_request(head: &BehaviourHead, request: &BehaviourScore) -> BehaviourResult {
    if let Some(refused) = check(request) {
        return refused;
    }
    let results = request
        .windows
        .iter()
        .map(|window| {
            let scores = score_window(head, &window.steps)
                .inspect_err(|e| {
                    tracing::debug!(window = %window.window_id, error = %e, "behaviour window not scored");
                })
                .ok();
            BehaviourWindowResult {
                window_id: window.window_id.clone(),
                scores,
            }
        })
        .collect();
    BehaviourResult {
        request_id: request.request_id.clone(),
        status: BehaviourStatus::Ok,
        reason: None,
        head_sha256: Some(head.info().sha256.clone()),
        results,
    }
}

/// The softmax scores of one window, or why it cannot be scored.
#[allow(clippy::cast_possible_truncation)]
fn score_window(
    head: &BehaviourHead,
    steps: &[Option<crate::protocol::BehaviourStep>],
) -> Result<Vec<f32>, String> {
    if steps.len() > MAX_BEHAVIOUR_STEPS {
        return Err(format!(
            "{} steps, at most {MAX_BEHAVIOUR_STEPS}",
            steps.len()
        ));
    }
    let vectors = steps
        .iter()
        .flatten()
        .map(|s| decode_vector(&s.vector).ok_or_else(|| "vector is not base64 f32".to_owned()))
        .collect::<Result<Vec<_>, _>>()?;
    let present: Vec<WindowStep<'_>> = steps
        .iter()
        .flatten()
        .zip(&vectors)
        .map(|(s, v)| WindowStep {
            vector: v,
            keypoints: s.keypoints.as_deref(),
            kinematics: &s.kinematics,
        })
        .collect();
    let score = head.score(&present).map_err(|e| e.to_string())?;
    Ok(score.probs.iter().map(|p| *p as f32).collect())
}

/// The `dd-behaviour` thread and its one-request-in-flight gate.
pub struct BehaviourWorker {
    jobs: std_mpsc::Sender<BehaviourScore>,
    busy: Arc<AtomicBool>,
    info: BehaviourHeadInfo,
}

impl BehaviourWorker {
    /// Starts the thread; replies go to the hub as [`HubIn::Event`]s (live, never spooled). The
    /// thread stops when the worker is dropped.
    pub fn start(head: BehaviourHead, hub: mpsc::Sender<HubIn>) -> std::io::Result<Self> {
        let (jobs, rx) = std_mpsc::channel::<BehaviourScore>();
        let busy = Arc::new(AtomicBool::new(false));
        let info = head_info(&head);
        let gate = Arc::clone(&busy);
        std::thread::Builder::new()
            .name("dd-behaviour".to_owned())
            .spawn(move || {
                while let Ok(request) = rx.recv() {
                    let reply = score_request(&head, &request);
                    gate.store(false, Ordering::Release);
                    if hub
                        .blocking_send(HubIn::Event(DaemonMessage::BehaviourResult(reply)))
                        .is_err()
                    {
                        break;
                    }
                }
            })?;
        Ok(Self { jobs, busy, info })
    }

    /// `hello.behaviourHead`.
    pub fn info(&self) -> &BehaviourHeadInfo {
        &self.info
    }

    /// Queues `request` for scoring, or returns the immediate reply (`invalid`, `busy`, or
    /// `no_head` when the thread is gone).
    pub fn submit(&self, request: BehaviourScore) -> Result<(), BehaviourResult> {
        if let Some(refused) = check(&request) {
            return Err(refused);
        }
        if self
            .busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(refuse(
                &request,
                BehaviourStatus::Busy,
                "another request is being scored".to_owned(),
            ));
        }
        self.jobs.send(request).map_err(|e| {
            self.busy.store(false, Ordering::Release);
            refuse(
                &e.0,
                BehaviourStatus::NoHead,
                "behaviour worker stopped".to_owned(),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use dd_vision::embed::encode_vector;
    use serde_json::Value;

    use super::*;
    use crate::protocol::{BehaviourStep, BehaviourWindow};

    fn fixture() -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../dd-vision/tests/fixtures/behaviour_reference.json");
        serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("json")
    }

    fn head(fx: &Value) -> BehaviourHead {
        BehaviourHead::from_json(
            &serde_json::to_vec(&fx["head"]).expect("head"),
            "ab",
            BehaviourInputs {
                embedding: ("fake", "fake"),
                pose: Some(("fake", "fake")),
            },
        )
        .expect("head loads")
    }

    #[allow(clippy::cast_possible_truncation)]
    fn f32s(v: &Value) -> Vec<f32> {
        v.as_array()
            .expect("array")
            .iter()
            .map(|x| x.as_f64().expect("number") as f32)
            .collect()
    }

    fn window(fx: &Value, index: usize, id: &str) -> BehaviourWindow {
        let steps = fx["windows"][index]["steps"]
            .as_array()
            .expect("steps")
            .iter()
            .map(|s| {
                Some(BehaviourStep {
                    vector: encode_vector(&f32s(&s["vector"])),
                    keypoints: s["pose"].as_array().map(|k| {
                        k.iter()
                            .map(|k| f32s(k).try_into().expect("triple"))
                            .collect()
                    }),
                    kinematics: f32s(&s["kinematics"]),
                })
            })
            .collect();
        BehaviourWindow {
            window_id: id.to_owned(),
            steps,
        }
    }

    fn expected(fx: &Value, index: usize) -> Vec<f64> {
        fx["windows"][index]["probs"]
            .as_array()
            .expect("probs")
            .iter()
            .map(|v| v.as_f64().expect("number"))
            .collect()
    }

    fn close(got: &[f32], want: &[f64]) -> bool {
        got.len() == want.len()
            && got
                .iter()
                .zip(want)
                .all(|(g, w)| (f64::from(*g) - w).abs() <= 1e-4)
    }

    #[test]
    fn scores_windows_in_request_order_and_skips_null_steps() {
        let fx = fixture();
        let head = head(&fx);
        assert_eq!(fx["windows"][1]["name"], "missing_step");
        let mut missing = window(&fx, 1, "b");
        // The reference window has 5 present steps; a null at the gap is skipped, not zeroed.
        missing.steps.insert(2, None);
        let mut bad = window(&fx, 0, "c");
        bad.steps[0].as_mut().unwrap().vector = "not base64!".to_owned();
        let mut short = window(&fx, 0, "d");
        short.steps.truncate(4);
        let request = BehaviourScore {
            request_id: "r1".to_owned(),
            windows: vec![
                window(&fx, 0, "a"),
                missing,
                bad,
                short,
                window(&fx, 2, "e"),
            ],
        };
        let reply = score_request(&head, &request);
        assert_eq!(reply.status, BehaviourStatus::Ok);
        assert_eq!(reply.request_id, "r1");
        assert_eq!(reply.head_sha256.as_deref(), Some("ab"));
        let ids: Vec<_> = reply.results.iter().map(|r| r.window_id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "c", "d", "e"]);
        assert!(close(
            reply.results[0].scores.as_ref().unwrap(),
            &expected(&fx, 0)
        ));
        assert!(close(
            reply.results[1].scores.as_ref().unwrap(),
            &expected(&fx, 1)
        ));
        assert_eq!(reply.results[2].scores, None);
        assert_eq!(reply.results[3].scores, None);
        assert!(close(
            reply.results[4].scores.as_ref().unwrap(),
            &expected(&fx, 2)
        ));
    }

    #[test]
    fn too_many_windows_is_invalid() {
        let fx = fixture();
        let head = head(&fx);
        let request = BehaviourScore {
            request_id: "big".to_owned(),
            windows: vec![window(&fx, 0, "w"); MAX_BEHAVIOUR_WINDOWS + 1],
        };
        let reply = score_request(&head, &request);
        assert_eq!(reply.status, BehaviourStatus::Invalid);
        assert_eq!(reply.results, []);
    }

    #[test]
    fn the_worker_scores_off_thread_and_answers_busy_meanwhile() {
        let fx = fixture();
        let (tx, mut rx) = mpsc::channel(4);
        let worker = BehaviourWorker::start(head(&fx), tx).expect("thread");
        assert_eq!(worker.info().window_steps, 6);
        assert_eq!(worker.info().classes.len(), 4);
        let request = |id: &str, n: usize| BehaviourScore {
            request_id: id.to_owned(),
            windows: vec![window(&fx, 0, "w"); n],
        };
        let refused = worker.submit(request("big", MAX_BEHAVIOUR_WINDOWS + 1));
        assert_eq!(refused.unwrap_err().status, BehaviourStatus::Invalid);
        worker
            .submit(request("one", MAX_BEHAVIOUR_WINDOWS))
            .expect("queued");
        // Still scoring 64 windows: the second request is turned away.
        // (Unless the first one already finished on a very fast machine: the gate reopened.)
        if let Err(reply) = worker.submit(request("two", 1)) {
            assert_eq!(reply.status, BehaviourStatus::Busy);
            assert_eq!(reply.request_id, "two");
        }
        let Some(HubIn::Event(DaemonMessage::BehaviourResult(reply))) = rx.blocking_recv() else {
            panic!("expected a behaviour.result");
        };
        assert_eq!(reply.request_id, "one");
        assert_eq!(reply.results.len(), MAX_BEHAVIOUR_WINDOWS);
        assert!(reply.results.iter().all(|r| r.scores.is_some()));
        // Once answered, the next request is accepted.
        while worker.submit(request("three", 1)).is_err() {
            std::thread::yield_now();
        }
    }
}
