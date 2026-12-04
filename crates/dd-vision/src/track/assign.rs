//! Minimum-cost linear assignment with a cost limit (Hungarian / Kuhn-Munkres, O(n^3)).
//!
//! `ByteTrack` calls `lap.lapjv(cost, extend_cost=True, cost_limit=thresh)`: a pair can only
//! be matched when its cost is at or below the limit, and the total cost plus half the limit
//! for every unmatched row and column is minimised. The same extension is used here: the
//! square matrix of size rows + cols gives every row a dummy column and every column a
//! dummy row at half the limit, so leaving a row and a column unmatched costs the limit and
//! a pair is only worth matching below it. Matrices stay small (the tracks and detections
//! of one camera frame), so a plain O(n^3) Hungarian is plenty.

/// A dense rows x cols cost matrix. Non-finite entries mark pairs that are never matched.
#[derive(Debug, Clone, PartialEq)]
pub struct CostMatrix {
    rows: usize,
    cols: usize,
    data: Vec<f64>,
}

impl CostMatrix {
    /// A matrix with every pair forbidden (infinite cost).
    pub fn new(rows: usize, cols: usize) -> Self {
        Self {
            rows,
            cols,
            data: vec![f64::INFINITY; rows * cols],
        }
    }

    /// A matrix whose entry (row, col) is `cost(row, col)`.
    pub fn from_fn(rows: usize, cols: usize, mut cost: impl FnMut(usize, usize) -> f64) -> Self {
        let data = (0..rows * cols).map(|i| cost(i / cols, i % cols)).collect();
        Self { rows, cols, data }
    }

    /// Number of rows.
    pub const fn rows(&self) -> usize {
        self.rows
    }

    /// Number of columns.
    pub const fn cols(&self) -> usize {
        self.cols
    }

    /// Cost of (row, col).
    pub fn get(&self, row: usize, col: usize) -> f64 {
        self.data[row * self.cols + col]
    }

    /// Set the cost of (row, col).
    pub fn set(&mut self, row: usize, col: usize, cost: f64) {
        self.data[row * self.cols + col] = cost;
    }
}

/// The optimal matching: matched (row, col) pairs and what stayed unmatched, all ascending.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Assignment {
    /// Matched (row, col) pairs, by row.
    pub matches: Vec<(usize, usize)>,
    /// Rows left unmatched.
    pub unmatched_rows: Vec<usize>,
    /// Columns left unmatched.
    pub unmatched_cols: Vec<usize>,
}

/// Match rows to columns at minimum total cost, never using a pair above `limit` (or a
/// non-finite one). A negative or non-finite `limit` matches nothing.
pub fn linear_assignment(cost: &CostMatrix, limit: f64) -> Assignment {
    let (rows, cols) = (cost.rows, cost.cols);
    let allowed = |c: f64| c.is_finite() && c <= limit;
    if rows == 0 || cols == 0 || !limit.is_finite() || limit < 0.0 {
        return Assignment {
            matches: Vec::new(),
            unmatched_rows: (0..rows).collect(),
            unmatched_cols: (0..cols).collect(),
        };
    }
    let n = rows + cols;
    let half = limit / 2.0;
    // Forbidden pairs cost more than any assignment that avoids them (all of which have n
    // entries of at most `span` in absolute value), so the optimum never uses one.
    let span = cost
        .data
        .iter()
        .copied()
        .filter(|&c| allowed(c))
        .fold(half, |acc, c| acc.max(c.abs()));
    let forbidden = 2.0 * n as f64 * (span + 1.0);
    let square: Vec<f64> = (0..n * n)
        .map(|i| match (i / n, i % n) {
            (r, c) if r < rows && c < cols => {
                let v = cost.get(r, c);
                if allowed(v) { v } else { forbidden }
            }
            (r, c) if r >= rows && c >= cols => 0.0,
            _ => half,
        })
        .collect();
    let col_of_row = hungarian(n, &square);
    let mut out = Assignment::default();
    let mut col_matched = vec![false; cols];
    for (r, &c) in col_of_row.iter().enumerate().take(rows) {
        if c < cols && allowed(cost.get(r, c)) {
            out.matches.push((r, c));
            col_matched[c] = true;
        } else {
            out.unmatched_rows.push(r);
        }
    }
    out.unmatched_cols = (0..cols).filter(|&c| !col_matched[c]).collect();
    out
}

/// Square Hungarian algorithm (shortest augmenting paths with potentials, O(n^3)) on a
/// row-major n x n matrix. Returns the column assigned to each row.
fn hungarian(n: usize, cost: &[f64]) -> Vec<usize> {
    // 1-based: column 0 is the virtual start of every augmenting path.
    let mut row_pot = vec![0.0; n + 1];
    let mut col_pot = vec![0.0; n + 1];
    let mut row_of_col = vec![0_usize; n + 1];
    let mut prev_col = vec![0_usize; n + 1];
    for row in 1..=n {
        row_of_col[0] = row;
        let mut col = 0;
        let mut min_slack = vec![f64::INFINITY; n + 1];
        let mut visited = vec![false; n + 1];
        loop {
            visited[col] = true;
            let cur_row = row_of_col[col];
            let mut delta = f64::INFINITY;
            let mut next_col = 0;
            for j in 1..=n {
                if visited[j] {
                    continue;
                }
                let slack = cost[(cur_row - 1) * n + (j - 1)] - row_pot[cur_row] - col_pot[j];
                if slack < min_slack[j] {
                    min_slack[j] = slack;
                    prev_col[j] = col;
                }
                if min_slack[j] < delta {
                    delta = min_slack[j];
                    next_col = j;
                }
            }
            for j in 0..=n {
                if visited[j] {
                    row_pot[row_of_col[j]] += delta;
                    col_pot[j] -= delta;
                } else {
                    min_slack[j] -= delta;
                }
            }
            col = next_col;
            if row_of_col[col] == 0 {
                break;
            }
        }
        // Flip the augmenting path.
        while col != 0 {
            let prev = prev_col[col];
            row_of_col[col] = row_of_col[prev];
            col = prev;
        }
    }
    let mut col_of_row = vec![0; n];
    for (col, &row) in row_of_col.iter().enumerate().skip(1) {
        if row > 0 {
            col_of_row[row - 1] = col - 1;
        }
    }
    col_of_row
}

#[cfg(test)]
mod tests {
    use super::*;

    /// xorshift64*: deterministic, no dependency.
    struct Rng(u64);

    impl Rng {
        fn next_u64(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }

        fn unit(&mut self) -> f64 {
            (self.next_u64() >> 11) as f64 / (1_u64 << 53) as f64
        }

        fn below(&mut self, n: usize) -> usize {
            usize::try_from(self.next_u64() % n as u64).unwrap_or(0)
        }
    }

    fn objective(cost: &CostMatrix, limit: f64, a: &Assignment) -> f64 {
        let matched: f64 = a.matches.iter().map(|&(r, c)| cost.get(r, c)).sum();
        matched + (a.unmatched_rows.len() + a.unmatched_cols.len()) as f64 * limit / 2.0
    }

    /// Minimum objective over every partial matching.
    fn brute_force(cost: &CostMatrix, limit: f64) -> f64 {
        fn search(cost: &CostMatrix, limit: f64, row: usize, used: &mut [bool], acc: f64) -> f64 {
            if row == cost.rows() {
                let free = used.iter().filter(|u| !**u).count();
                return acc + free as f64 * limit / 2.0;
            }
            let mut best = search(cost, limit, row + 1, used, acc + limit / 2.0);
            for col in 0..cost.cols() {
                let c = cost.get(row, col);
                if !used[col] && c.is_finite() && c <= limit {
                    used[col] = true;
                    best = best.min(search(cost, limit, row + 1, used, acc + c));
                    used[col] = false;
                }
            }
            best
        }
        search(cost, limit, 0, &mut vec![false; cost.cols()], 0.0)
    }

    fn assert_valid(cost: &CostMatrix, limit: f64, a: &Assignment) {
        let mut rows: Vec<usize> = a
            .matches
            .iter()
            .map(|m| m.0)
            .chain(a.unmatched_rows.iter().copied())
            .collect();
        let mut cols: Vec<usize> = a
            .matches
            .iter()
            .map(|m| m.1)
            .chain(a.unmatched_cols.iter().copied())
            .collect();
        rows.sort_unstable();
        cols.sort_unstable();
        assert_eq!(rows, (0..cost.rows()).collect::<Vec<_>>(), "{a:?}");
        assert_eq!(cols, (0..cost.cols()).collect::<Vec<_>>(), "{a:?}");
        for &(r, c) in &a.matches {
            let v = cost.get(r, c);
            assert!(v.is_finite() && v <= limit, "matched ({r}, {c}) at {v}");
        }
    }

    #[test]
    fn empty_matrices_match_nothing() {
        let a = linear_assignment(&CostMatrix::new(0, 3), 0.8);
        assert_eq!(a.unmatched_cols, vec![0, 1, 2]);
        let a = linear_assignment(&CostMatrix::new(2, 0), 0.8);
        assert_eq!(a.unmatched_rows, vec![0, 1]);
    }

    #[test]
    fn prefers_the_cheaper_total_over_the_greedy_pick() {
        // Greedy takes (0, 0) at 0.1 and strands row 1; the optimum crosses over.
        let cost = CostMatrix::from_fn(2, 2, |r, c| [[0.1, 0.2], [0.2, 0.9]][r][c]);
        let a = linear_assignment(&cost, 0.8);
        assert_eq!(a.matches, vec![(0, 1), (1, 0)]);
        assert!(a.unmatched_rows.is_empty() && a.unmatched_cols.is_empty());
    }

    #[test]
    fn never_matches_above_the_limit_or_forbidden_pairs() {
        let mut cost = CostMatrix::new(2, 2);
        cost.set(0, 0, 0.85);
        cost.set(1, 1, 0.3);
        let a = linear_assignment(&cost, 0.8);
        assert_eq!(a.matches, vec![(1, 1)]);
        assert_eq!(a.unmatched_rows, vec![0]);
        assert_eq!(a.unmatched_cols, vec![0]);
        assert_eq!(linear_assignment(&cost, -1.0).matches, []);
        assert_eq!(linear_assignment(&cost, f64::NAN).matches, []);
    }

    #[test]
    fn matches_brute_force_on_random_matrices() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        for case in 0..400 {
            let rows = rng.below(6);
            let cols = rng.below(6);
            let limit = [0.5, 0.7, 0.8, 1.0][case % 4];
            let cost = CostMatrix::from_fn(rows, cols, |_, _| {
                if rng.unit() < 0.2 {
                    f64::INFINITY
                } else {
                    rng.unit() * 1.2
                }
            });
            let a = linear_assignment(&cost, limit);
            assert_valid(&cost, limit, &a);
            let got = objective(&cost, limit, &a);
            let want = brute_force(&cost, limit);
            assert!(
                (got - want).abs() < 1e-9,
                "case {case}: {got} vs {want} for {cost:?}"
            );
        }
    }
}
