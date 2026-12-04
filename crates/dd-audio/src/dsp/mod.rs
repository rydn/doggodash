//! Log-mel front end that must match `YAMNet`'s `features.py` and `params.py`, plus the
//! energy gate, onset detector and 96-frame patcher built on the same frame stream.

pub mod gate;
pub mod mel;
pub mod onset;
pub mod patch;

pub use gate::{Gate, GateParams};
pub use mel::{MelFrame, MelSpec, MelStream, log_mel_batch};
pub use onset::OnsetDetector;
pub use patch::{Patch, Patcher};

pub const SAMPLE_RATE: u32 = 16_000;
pub const FRAME_LEN: usize = 400;
pub const HOP: usize = 160;
pub const FFT_LEN: usize = 512;
pub const MEL_BANDS: usize = 64;
pub const PATCH_FRAMES: usize = 96;
pub const PATCH_HOP: usize = 48;
pub const LOG_OFFSET: f32 = 0.001;
/// Lowest value `MelFrame::energy_db` takes (digital silence).
pub const ENERGY_FLOOR_DB: f32 = -120.0;
