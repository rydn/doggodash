//! Constant-velocity Kalman filter over (centre x, centre y, aspect, height): the motion
//! model `ByteTrack` takes from `DeepSORT`, with the time step taken from real frame
//! timestamps because the sampler switches between 2 and 10 fps.
//!
//! Ported from `yolox/tracker/kalman_filter.py` of `ByteTrack`
//! (<https://github.com/ifzhang/ByteTrack>, MIT License, Copyright (c) 2021 Yifu Zhang).
//! Changes: fixed-size arrays and a Cholesky solve instead of numpy and scipy; velocities
//! are per second; the process noise is the reference noise of one 30 fps frame scaled by
//! the real elapsed time, so the filter behaves the same at any frame rate.

use super::geometry::BBox;

/// State size: (x, y, a, h) and their velocities.
const DIM: usize = 8;

/// A state vector: centre x, centre y, aspect (w/h), height, then their velocities per second.
pub type Vector = [f64; DIM];
/// An 8 x 8 state covariance.
pub type Matrix = [[f64; DIM]; DIM];
type Mat4 = [[f64; 4]; 4];

/// Noise model of the filter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct KalmanConfig {
    /// Position noise per reference frame, as a fraction of the box height (`ByteTrack`: 1/20).
    pub std_weight_position: f64,
    /// Velocity noise per reference frame, as a fraction of the box height (`ByteTrack`: 1/160).
    pub std_weight_velocity: f64,
    /// The frame length the weights are defined for, in seconds (`ByteTrack` ran at 30 fps).
    pub reference_dt_s: f64,
}

impl Default for KalmanConfig {
    fn default() -> Self {
        Self {
            std_weight_position: 1.0 / 20.0,
            std_weight_velocity: 1.0 / 160.0,
            reference_dt_s: 1.0 / 30.0,
        }
    }
}

/// Mean and covariance of one track's state.
#[derive(Debug, Clone, PartialEq)]
pub struct KalmanState {
    /// Centre x, centre y, aspect, height, then their velocities per second.
    pub mean: Vector,
    /// State covariance.
    pub covariance: Matrix,
}

impl KalmanState {
    /// The box at the mean.
    pub fn bbox(&self) -> BBox {
        BBox::from_xyah([self.mean[0], self.mean[1], self.mean[2], self.mean[3]])
    }

    /// Zero every velocity, so predictions stay where the track was last seen.
    pub fn stop(&mut self) {
        self.mean[4..].fill(0.0);
    }

    /// Zero the height velocity only (what `ByteTrack` does for every lost track).
    pub fn stop_height(&mut self) {
        self.mean[7] = 0.0;
    }
}

impl KalmanConfig {
    /// Noise standard deviations of (x, y, a, h, vx, vy, va, vh) for a box of height
    /// `height`, per reference frame. `ByteTrack` scales the position terms by 2 and the
    /// velocity terms by 10 at initiation, and by 1 when predicting.
    fn sigmas(&self, height: f64, position_factor: f64, velocity_factor: f64) -> Vector {
        let pos = position_factor * self.std_weight_position * height;
        let vel = velocity_factor * self.std_weight_velocity * height / self.reference_dt_s;
        [
            pos,
            pos,
            1e-2,
            pos,
            vel,
            vel,
            1e-5 / self.reference_dt_s,
            vel,
        ]
    }

    /// A new state at `measurement` (x, y, a, h) with zero velocity.
    pub fn initiate(&self, measurement: [f64; 4]) -> KalmanState {
        let mut mean = [0.0; DIM];
        mean[..4].copy_from_slice(&measurement);
        let sigmas = self.sigmas(measurement[3], 2.0, 10.0);
        let mut covariance = [[0.0; DIM]; DIM];
        for (i, (row, sigma)) in covariance.iter_mut().zip(sigmas).enumerate() {
            row[i] = sigma * sigma;
        }
        KalmanState { mean, covariance }
    }

    /// Move the state `dt_s` seconds forward. A zero, negative or non-finite step does
    /// nothing (frame timestamps are estimates and may repeat or step back).
    pub fn predict(&self, state: &mut KalmanState, dt_s: f64) {
        if !dt_s.is_finite() || dt_s <= 0.0 {
            return;
        }
        let sigmas = self.sigmas(state.mean[3], 1.0, 1.0);
        let (position, velocity) = state.mean.split_at_mut(4);
        for (p, v) in position.iter_mut().zip(velocity.iter()) {
            *p += v * dt_s;
        }
        let motion = motion_matrix(dt_s);
        let mut covariance = mul(&mul(&motion, &state.covariance), &transpose(&motion));
        // Random-walk noise: its variance grows linearly with the elapsed reference frames.
        let frames = dt_s / self.reference_dt_s;
        for (i, (row, sigma)) in covariance.iter_mut().zip(sigmas).enumerate() {
            row[i] += sigma * sigma * frames;
        }
        state.covariance = covariance;
    }

    /// Correct the state with a measured box (x, y, a, h).
    pub fn update(&self, state: &mut KalmanState, measurement: [f64; 4]) {
        let pos = self.std_weight_position * state.mean[3];
        let noise = [pos * pos, pos * pos, 1e-1 * 1e-1, pos * pos];
        // P H^T (8 x 4): H picks the first four state entries.
        let mut cross = [[0.0; 4]; DIM];
        for (row, cov_row) in cross.iter_mut().zip(&state.covariance) {
            row.copy_from_slice(&cov_row[..4]);
        }
        // Innovation covariance S = H P H^T + R.
        let mut innovation_cov: Mat4 = [[0.0; 4]; 4];
        for (i, (row, cross_row)) in innovation_cov.iter_mut().zip(&cross).enumerate() {
            *row = *cross_row;
            row[i] += noise[i];
        }
        let Some(lower) = cholesky(&innovation_cov) else {
            // Not positive definite (numerically broken): restart from the measurement.
            *state = self.initiate(measurement);
            return;
        };
        // Kalman gain K = P H^T S^-1, one row per state entry.
        let gain: [[f64; 4]; DIM] = std::array::from_fn(|i| cholesky_solve(&lower, cross[i]));
        let innovation: [f64; 4] = std::array::from_fn(|i| measurement[i] - state.mean[i]);
        for (m, gain_row) in state.mean.iter_mut().zip(&gain) {
            *m += dot4(gain_row, &innovation);
        }
        // P' = P - K S K^T = P - K (P H^T)^T.
        for (cov_row, gain_row) in state.covariance.iter_mut().zip(&gain) {
            for (cell, cross_row) in cov_row.iter_mut().zip(&cross) {
                *cell -= dot4(gain_row, cross_row);
            }
        }
        symmetrize(&mut state.covariance);
    }
}

/// F: position += velocity * dt.
fn motion_matrix(dt_s: f64) -> Matrix {
    let mut m = [[0.0; DIM]; DIM];
    for (i, row) in m.iter_mut().enumerate() {
        row[i] = 1.0;
        if i < 4 {
            row[i + 4] = dt_s;
        }
    }
    m
}

fn mul(a: &Matrix, b: &Matrix) -> Matrix {
    let mut out = [[0.0; DIM]; DIM];
    for (out_row, a_row) in out.iter_mut().zip(a) {
        for (j, cell) in out_row.iter_mut().enumerate() {
            *cell = a_row.iter().zip(b).map(|(x, b_row)| x * b_row[j]).sum();
        }
    }
    out
}

fn transpose(a: &Matrix) -> Matrix {
    std::array::from_fn(|i| std::array::from_fn(|j| a[j][i]))
}

/// Average out the asymmetry rounding leaves in a covariance.
fn symmetrize(m: &mut Matrix) {
    let t = transpose(m);
    for (row, t_row) in m.iter_mut().zip(&t) {
        for (cell, other) in row.iter_mut().zip(t_row) {
            *cell = f64::midpoint(*cell, *other);
        }
    }
}

fn dot4(a: &[f64; 4], b: &[f64; 4]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Lower-triangular L with L L^T = `spd`, or `None` when `spd` is not positive definite.
#[allow(clippy::needless_range_loop)] // index form mirrors the textbook algorithm
fn cholesky(spd: &Mat4) -> Option<Mat4> {
    let mut lower: Mat4 = [[0.0; 4]; 4];
    for i in 0..4 {
        for j in 0..=i {
            let dot: f64 = (0..j).map(|k| lower[i][k] * lower[j][k]).sum();
            let value = spd[i][j] - dot;
            if i == j {
                if !value.is_finite() || value <= 0.0 {
                    return None;
                }
                lower[i][i] = value.sqrt();
            } else {
                lower[i][j] = value / lower[j][j];
            }
        }
    }
    Some(lower)
}

/// Solve L L^T x = `rhs` by forward then backward substitution.
#[allow(clippy::needless_range_loop)] // index form mirrors the textbook algorithm
fn cholesky_solve(lower: &Mat4, rhs: [f64; 4]) -> [f64; 4] {
    let mut forward = [0.0; 4];
    for i in 0..4 {
        let dot: f64 = (0..i).map(|k| lower[i][k] * forward[k]).sum();
        forward[i] = (rhs[i] - dot) / lower[i][i];
    }
    let mut out = [0.0; 4];
    for i in (0..4).rev() {
        let dot: f64 = (i + 1..4).map(|k| lower[k][i] * out[k]).sum();
        out[i] = (forward[i] - dot) / lower[i][i];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_symmetric(m: &Matrix) {
        let t = transpose(m);
        for (i, (row, t_row)) in m.iter().zip(&t).enumerate() {
            for (j, (a, b)) in row.iter().zip(t_row).enumerate() {
                assert!((a - b).abs() < 1e-12, "asymmetric at {i},{j}");
            }
            assert!(row[i] > 0.0, "variance {i} not positive");
        }
    }

    /// Track a box moving at `vx` per second for `seconds` at `fps`; returns the state.
    fn track_constant_velocity(vx: f64, fps: f64, seconds: f64) -> KalmanState {
        let kf = KalmanConfig::default();
        let dt = 1.0 / fps;
        let mut state = kf.initiate(BBox::new(0.1, 0.4, 0.12, 0.2).to_xyah());
        let mut t = 0.0;
        while t < seconds {
            t += dt;
            kf.predict(&mut state, dt);
            kf.update(
                &mut state,
                BBox::new(0.1 + vx * t, 0.4, 0.12, 0.2).to_xyah(),
            );
            assert_symmetric(&state.covariance);
        }
        state
    }

    #[test]
    fn initiate_sits_on_the_measurement_without_velocity() {
        let kf = KalmanConfig::default();
        let state = kf.initiate([0.5, 0.5, 0.6, 0.2]);
        for (got, want) in state
            .mean
            .iter()
            .zip([0.5, 0.5, 0.6, 0.2, 0.0, 0.0, 0.0, 0.0])
        {
            assert!((got - want).abs() < f64::EPSILON, "{:?}", state.mean);
        }
        assert_symmetric(&state.covariance);
    }

    #[test]
    fn predict_ignores_empty_and_backward_steps() {
        let kf = KalmanConfig::default();
        let mut state = kf.initiate([0.5, 0.5, 0.6, 0.2]);
        state.mean[4] = 0.3;
        let before = state.clone();
        kf.predict(&mut state, 0.0);
        kf.predict(&mut state, -0.2);
        kf.predict(&mut state, f64::NAN);
        assert_eq!(state, before);
        kf.predict(&mut state, 0.5);
        assert!((state.mean[0] - 0.65).abs() < 1e-12);
        assert!(state.covariance[0][0] > before.covariance[0][0]);
    }

    #[test]
    fn learns_a_constant_velocity_at_any_frame_rate() {
        for fps in [2.0, 5.0, 10.0] {
            let state = track_constant_velocity(0.15, fps, 4.0);
            let vx = state.mean[4];
            assert!((vx - 0.15).abs() < 0.01, "fps {fps}: vx {vx}");
            assert!(
                state.mean[5].abs() < 1e-6,
                "fps {fps}: vy {}",
                state.mean[5]
            );
        }
    }

    #[test]
    fn predicts_through_a_one_second_gap() {
        let kf = KalmanConfig::default();
        let mut state = track_constant_velocity(0.15, 5.0, 4.0);
        let x_before = state.bbox().x;
        for _ in 0..5 {
            kf.predict(&mut state, 0.2);
        }
        let moved = state.bbox().x - x_before;
        assert!((moved - 0.15).abs() < 0.01, "moved {moved}");
    }

    #[test]
    fn update_pulls_towards_the_measurement_and_shrinks_the_variance() {
        let kf = KalmanConfig::default();
        let mut state = kf.initiate([0.5, 0.5, 0.6, 0.2]);
        kf.predict(&mut state, 0.2);
        let variance = state.covariance[0][0];
        kf.update(&mut state, [0.52, 0.5, 0.6, 0.2]);
        assert!(state.mean[0] > 0.5 && state.mean[0] < 0.52);
        assert!(state.covariance[0][0] < variance);
        assert_symmetric(&state.covariance);
    }

    #[test]
    fn stopping_zeroes_velocities() {
        let kf = KalmanConfig::default();
        let mut state = track_constant_velocity(0.15, 5.0, 2.0);
        state.stop_height();
        assert!(state.mean[7].abs() < f64::EPSILON && state.mean[4] > 0.1);
        state.stop();
        let x = state.mean[0];
        kf.predict(&mut state, 1.0);
        assert!((state.mean[0] - x).abs() < f64::EPSILON);
    }

    #[test]
    fn cholesky_solves_a_known_system() {
        let spd = [
            [4.0, 2.0, 0.0, 0.0],
            [2.0, 3.0, 0.0, 0.0],
            [0.0, 0.0, 2.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let lower = cholesky(&spd).expect("positive definite");
        let x = cholesky_solve(&lower, [8.0, 7.0, 2.0, 3.0]);
        // 4a + 2b = 8, 2a + 3b = 7 -> a = 1.25, b = 1.5.
        for (got, want) in x.iter().zip([1.25, 1.5, 1.0, 3.0]) {
            assert!((got - want).abs() < 1e-12, "{x:?}");
        }
        assert!(cholesky(&[[0.0; 4]; 4]).is_none());
    }
}
