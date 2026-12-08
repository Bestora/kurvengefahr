//! **Outline & fill** (`outlinefill`): threshold the image into closed shapes (like `contours`),
//! inset the perimeter by half the active pen width so ink stays strictly inside the true shape
//! boundary, and fill the interior with a selectable pattern spaced by `pen_width * (1 - overlap)`.
//! Any tight corners or residual narrow centers left uncovered by the pattern receive small
//! touch-up strokes strictly inside the inset boundary (overdraw allowed; zero bleed outside).
//!
//! Patterns are dispatched through [`FillPattern`] and [`fill_with_pattern`] over a shared
//! [`FillContext`]. Adding a new fill pattern = one enum variant + one pure fill function + one
//! match arm here (and one entry in `OUTLINE_FILL_PATTERNS` on the TS side).

use std::collections::VecDeque;

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::float::single::SingleFloatOverlay;
use i_overlay::i_shape::base::data::Shapes;
use i_overlay::mesh::outline::offset::OutlineOffset;
use i_overlay::mesh::style::{LineJoin, OutlineStyle};

use super::{contours, Grid, Params};
use crate::geom::{Point, Stroke};
use crate::hatch;
use crate::poly::P;
use crate::shapes::simplify;

/// Export sub-part tags (matching hatch-filled vector shapes: 1 = Outline, 2 = Fill).
const PART_OUTLINE: u16 = 1;
const PART_FILL: u16 = 2;

/// Minimum pen width (mm) so degenerate inputs never divide by zero or explode level counts.
const MIN_PEN_WIDTH_MM: f32 = 0.05;
/// Hard cap on concentric inset rings to bound compute on extreme size / pen-width ratios.
const MAX_INSET_LEVELS: usize = 600;
/// Cap on coverage-grid cells used to detect uncovered tight corners and residual centers.
const MAX_COV_CELLS: usize = 1_500_000;
/// Angular discretization for `LineJoin::Round` on inward offsets (radians).
const JOIN_ROUND_RAD: f32 = 0.15;

/// Selectable interior fill patterns for `outlinefill`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FillPattern {
    /// Nested inset contours following the outline inward (closed loops, not a spiral).
    Concentric,
    /// Nested inset contours linked into continuous inward-spiraling strokes.
    Spiral,
    /// Parallel straight lines at a configurable angle.
    Lines,
}

impl FillPattern {
    pub fn parse(s: &str) -> Self {
        match s {
            "spiral" => Self::Spiral,
            "lines" => Self::Lines,
            _ => Self::Concentric,
        }
    }
}

/// Shared geometric context handed to every fill pattern routine.
struct FillContext<'a> {
    /// Normalized true shape regions traced from the image (even-odd outer + hole contours).
    source: &'a Shapes<[f32; 2]>,
    /// Safe centerline region: `source` inset by `pen_width / 2`. Every point here can carry a
    /// pen-down mark of width `pen_width` without bleeding outside `source`.
    inset_outline: &'a Shapes<[f32; 2]>,
    /// Active pen stroke width in mm.
    pen_width: f32,
    /// Center-to-center spacing between adjacent fill passes (`pen_width * (1 - overlap)`).
    step: f32,
    /// Fill direction angle in degrees (used by directional patterns like `Lines`).
    angle_deg: f32,
}

/// Entry point for the `outlinefill` raster method.
pub fn outline_fill(grid: &Grid, p: &Params) -> Vec<Stroke> {
    let raw = contours::contours(grid, p);
    if raw.is_empty() {
        return vec![];
    }
    let pen_width = if p.pen_width_mm.is_finite() && p.pen_width_mm > 0.0 {
        p.pen_width_mm.max(MIN_PEN_WIDTH_MM)
    } else {
        0.4
    };
    let overlap = if p.fill_overlap.is_finite() {
        p.fill_overlap.clamp(0.0, 0.95)
    } else {
        0.15
    };
    let step = (pen_width * (1.0 - overlap)).max(pen_width * 0.05);
    let pattern = FillPattern::parse(&p.fill_pattern);

    // Normalize the traced loops into canonical even-odd shapes (outer rings + holes).
    let contours_2d: Vec<Vec<[f32; 2]>> = raw
        .iter()
        .filter_map(|s| {
            let pts = strip_closing(&s.points);
            if pts.len() < 3 {
                None
            } else {
                Some(pts.iter().map(|q| [q.x, q.y]).collect())
            }
        })
        .collect();
    if contours_2d.is_empty() {
        return vec![];
    }
    let empty: Vec<Vec<[f32; 2]>> = Vec::new();
    let source = contours_2d.overlay(&empty, OverlayRule::Subject, FillRule::EvenOdd);
    if source.is_empty() {
        return vec![];
    }

    outline_fill_shapes(&source, pen_width, step, pattern, p.angle)
}

/// Core geometry pipeline over normalized even-odd `source` shapes (factored out for direct
/// geometric testing without rasterization noise).
fn outline_fill_shapes(
    source: &Shapes<[f32; 2]>,
    pen_width: f32,
    step: f32,
    pattern: FillPattern,
    angle_deg: f32,
) -> Vec<Stroke> {
    let half_w = pen_width * 0.5;
    let inset_outline = inset_shapes(source, half_w);
    if inset_outline.is_empty() {
        return vec![];
    }

    let mut out: Vec<Stroke> = Vec::new();
    // 1. Pen-width-respecting outline (part = 1).
    for shape in &inset_outline {
        for contour in shape {
            if let Some(s) = closed_stroke(contour, PART_OUTLINE) {
                out.push(s);
            }
        }
    }

    // 2. Interior fill from the selected pattern (part = 2).
    let ctx = FillContext {
        source,
        inset_outline: &inset_outline,
        pen_width,
        step,
        angle_deg,
    };
    let mut fill_strokes = fill_with_pattern(pattern, &ctx);
    for s in &mut fill_strokes {
        s.part = PART_FILL;
    }
    out.extend(fill_strokes);

    // 3. Fill any remaining tight-corner or residual-center gaps strictly inside `inset_outline`.
    let gap_strokes = fill_uncovered_gaps(&inset_outline, &out, pen_width, step);
    out.extend(gap_strokes);

    out
}

/// Dispatch to the active fill pattern. Add new patterns by adding a [`FillPattern`] variant and
/// a match arm here.
fn fill_with_pattern(pattern: FillPattern, ctx: &FillContext) -> Vec<Stroke> {
    match pattern {
        FillPattern::Concentric => fill_concentric(ctx),
        FillPattern::Spiral => fill_spiral(ctx),
        FillPattern::Lines => fill_lines(ctx),
    }
}

// --- Pattern 1: Concentric rings (not a spiral) --------------------------------------------------

fn fill_concentric(ctx: &FillContext) -> Vec<Stroke> {
    let mut out = Vec::new();
    for shapes in collect_inset_levels(ctx) {
        for shape in &shapes {
            for contour in shape {
                if let Some(s) = closed_stroke(contour, PART_FILL) {
                    out.push(s);
                }
            }
        }
    }
    out
}

// --- Pattern 2: Concentric inward spiral ---------------------------------------------------------

/// Ring prepared for arc-length walks and nearest-point projections.
struct SpiralRing {
    pts: Vec<P>,
    cum: Vec<f32>,
    total: f32,
    is_hole: bool,
}

impl SpiralRing {
    fn from_contour(contour: &[[f32; 2]], is_hole: bool) -> Option<Self> {
        let mut pts: Vec<P> = contour.iter().map(|&[x, y]| (x, y)).collect();
        pts.dedup_by(|a, b| dist2(*a, *b) < 1e-10);
        while pts.len() > 1 && dist2(pts[0], *pts.last().unwrap()) < 1e-10 {
            pts.pop();
        }
        if pts.len() < 3 {
            return None;
        }
        // Consistent positive (CCW in math coords) winding so every ring in a chain walks the same
        // rotational direction.
        if signed_area(&pts) < 0.0 {
            pts.reverse();
        }
        let n = pts.len();
        let mut cum = Vec::with_capacity(n);
        let mut acc = 0.0;
        for i in 0..n {
            cum.push(acc);
            acc += dist2(pts[i], pts[(i + 1) % n]).sqrt();
        }
        if acc < 1e-5 {
            return None;
        }
        Some(SpiralRing {
            pts,
            cum,
            total: acc,
            is_hole,
        })
    }

    fn wrap(&self, a: f32) -> f32 {
        a.rem_euclid(self.total)
    }

    fn seg_of(&self, a: f32) -> usize {
        let a = self.wrap(a);
        match self.cum.partition_point(|&c| c <= a) {
            0 => 0,
            i => i - 1,
        }
    }

    fn point_at(&self, a: f32) -> P {
        let a = self.wrap(a);
        let i = self.seg_of(a);
        let j = (i + 1) % self.pts.len();
        let seg_len = (self.cum.get(i + 1).copied().unwrap_or(self.total) - self.cum[i]).max(1e-12);
        let t = ((a - self.cum[i]) / seg_len).clamp(0.0, 1.0);
        let (p, q) = (self.pts[i], self.pts[j]);
        (p.0 + (q.0 - p.0) * t, p.1 + (q.1 - p.1) * t)
    }

    fn nearest_arc(&self, p: P) -> f32 {
        let n = self.pts.len();
        let (mut best, mut best_arc) = (f32::INFINITY, 0.0);
        for i in 0..n {
            let (a, b) = (self.pts[i], self.pts[(i + 1) % n]);
            let (dx, dy) = (b.0 - a.0, b.1 - a.1);
            let l2 = dx * dx + dy * dy;
            let t = if l2 <= 1e-12 {
                0.0
            } else {
                (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / l2).clamp(0.0, 1.0)
            };
            let q = (a.0 + t * dx, a.1 + t * dy);
            let d = dist2(p, q);
            if d < best {
                best = d;
                best_arc = self.cum[i] + t * l2.sqrt();
            }
        }
        self.wrap(best_arc)
    }

    /// Seed arc on the midpoint of the longest edge so the seam sits on a clean flank, not a tip.
    fn flank_seed_arc(&self) -> f32 {
        let n = self.pts.len();
        let (mut best_len, mut best_arc) = (-1.0_f32, 0.0);
        for i in 0..n {
            let len = dist2(self.pts[i], self.pts[(i + 1) % n]).sqrt();
            if len > best_len {
                best_len = len;
                best_arc = self.cum[i] + len * 0.5;
            }
        }
        self.wrap(best_arc)
    }

    /// Append a forward walk from `from` covering `len` of arc (including intermediate vertices).
    fn emit_forward(&self, from: f32, len: f32, out: &mut Vec<P>) {
        let n = self.pts.len();
        push_dedup(out, self.point_at(from));
        let mut travelled = 0.0;
        let i = self.seg_of(from);
        let mut v = (i + 1) % n;
        let mut guard = 2 * n + 4;
        loop {
            let varc = self.cum[v];
            let ahead = self.wrap(varc - from);
            if ahead >= len || ahead <= 1e-6 || guard == 0 {
                break;
            }
            if ahead > travelled {
                push_dedup(out, self.pts[v]);
                travelled = ahead;
            }
            v = (v + 1) % n;
            guard -= 1;
        }
        push_dedup(out, self.point_at(from + len));
    }
}

/// Build an inward spiral across the nested inset rings: outer-ring chains spiral inward
/// (level 0 → 1 → 2 → …), and hole-ring chains spiral outward around each hole. Where a ring
/// splits into multiple lobes (or holes merge), the first branch continues smoothly and sibling
/// branches start their own spiral strokes.
fn fill_spiral(ctx: &FillContext) -> Vec<Stroke> {
    let raw_levels = collect_inset_levels(ctx);
    if raw_levels.is_empty() {
        return vec![];
    }

    // Flatten each level into SpiralRings, remembering outer vs hole polarity.
    let mut levels: Vec<Vec<SpiralRing>> = Vec::with_capacity(raw_levels.len());
    for shapes in &raw_levels {
        let mut lvl = Vec::new();
        for shape in shapes {
            for (ci, contour) in shape.iter().enumerate() {
                if let Some(ring) = SpiralRing::from_contour(contour, ci > 0) {
                    lvl.push(ring);
                }
            }
        }
        if !lvl.is_empty() {
            levels.push(lvl);
        }
    }
    if levels.is_empty() {
        return vec![];
    }

    // Link each ring at level `l` to its immediate next-level ring(s) of the same polarity:
    // - Outer rings shrink inward: `child` (l+1) is strictly inside `parent` (l).
    // - Hole rings grow outward: `parent` (l) is strictly inside `child` (l+1).
    let n_lvls = levels.len();
    let mut children: Vec<Vec<Vec<usize>>> = levels.iter().map(|l| vec![vec![]; l.len()]).collect();
    let mut parents: Vec<Vec<Vec<usize>>> = levels.iter().map(|l| vec![vec![]; l.len()]).collect();

    for l in 0..n_lvls - 1 {
        // Outer rings: each outer ring in l+1 picks the smallest enclosing outer ring in l.
        for (ci, child) in levels[l + 1].iter().enumerate() {
            if child.is_hole {
                continue;
            }
            let sample = child.pts[0];
            let mut best: Option<(usize, f32)> = None;
            for (pi, par) in levels[l].iter().enumerate() {
                if par.is_hole {
                    continue;
                }
                if point_in_ring(&par.pts, sample.0, sample.1) {
                    let a = signed_area(&par.pts).abs();
                    if best.is_none_or(|(_, ba)| a < ba) {
                        best = Some((pi, a));
                    }
                }
            }
            if let Some((pi, _)) = best {
                children[l][pi].push(ci);
                parents[l + 1][ci].push(pi);
            }
        }
        // Hole rings: each hole ring in l picks the smallest enclosing hole ring in l+1.
        for (pi, par) in levels[l].iter().enumerate() {
            if !par.is_hole {
                continue;
            }
            let sample = par.pts[0];
            let mut best: Option<(usize, f32)> = None;
            for (ci, child) in levels[l + 1].iter().enumerate() {
                if !child.is_hole {
                    continue;
                }
                if point_in_ring(&child.pts, sample.0, sample.1) {
                    let a = signed_area(&child.pts).abs();
                    if best.is_none_or(|(_, ba)| a < ba) {
                        best = Some((ci, a));
                    }
                }
            }
            if let Some((ci, _)) = best {
                children[l][pi].push(ci);
                parents[l + 1][ci].push(pi);
            }
        }
    }

    // Decompose into maximal 1-to-1 chains (breaking cleanly at splits and merges).
    // A chain continues from (l, i) to (l+1, c) iff i has exactly 1 child c AND c has exactly 1 parent i.
    // Even nicer: at a 1-to-many split we let the first child continue the parent's chain when the
    // child has a single parent, so one lobe keeps spiraling without a pen lift!
    let mut visited: Vec<Vec<bool>> = levels.iter().map(|l| vec![false; l.len()]).collect();
    let mut out = Vec::new();

    for l in 0..n_lvls {
        for i in 0..levels[l].len() {
            if visited[l][i] {
                continue;
            }
            let mut chain: Vec<(usize, usize)> = vec![(l, i)];
            visited[l][i] = true;
            let (mut cl, mut ci) = (l, i);
            while cl + 1 < n_lvls {
                // Pick the first unvisited child that has `ci` as its sole parent (avoid crossing a
                // hole merge).
                let next = children[cl][ci]
                    .iter()
                    .copied()
                    .find(|&c| !visited[cl + 1][c] && parents[cl + 1][c].len() == 1);
                let Some(ni) = next else { break };
                // Only continue across a split if the child is actually close (within ~2.5*step);
                // otherwise start a fresh spiral so the bridge never leaps across the shape.
                let seed_p = levels[cl + 1][ni].point_at(levels[cl + 1][ni].flank_seed_arc());
                let proj_a = levels[cl][ci].nearest_arc(seed_p);
                let bridge_d = dist2(seed_p, levels[cl][ci].point_at(proj_a)).sqrt();
                if bridge_d > ctx.step * 2.5 {
                    break;
                }
                visited[cl + 1][ni] = true;
                chain.push((cl + 1, ni));
                cl += 1;
                ci = ni;
            }

            emit_spiral_chain(&levels, &chain, ctx.step, &mut out);
        }
    }

    out
}

/// Emit one continuous spiral stroke from a chain of consecutive nested rings.
fn emit_spiral_chain(
    levels: &[Vec<SpiralRing>],
    chain: &[(usize, usize)],
    step: f32,
    out: &mut Vec<Stroke>,
) {
    let m = chain.len();
    if m == 0 {
        return;
    }
    let ring = |k: usize| &levels[chain[k].0][chain[k].1];

    // Single-ring chain: just a closed loop.
    if m == 1 {
        let r = ring(0);
        let mut pts: Vec<Point> = r.pts.iter().map(|&(x, y)| pt(x, y)).collect();
        pts.push(pts[0]);
        out.push(make_stroke(pts, PART_FILL));
        return;
    }

    // Build the seam ladder by projecting from the ENCLOSED (smaller) ring to the ENCLOSING
    // (larger) ring, so each step is ≈ `step` and never teleports across a concave bay:
    // - Outer chains shrink as k grows → ring(m-1) is smallest, project k+1 → k (bottom-up).
    // - Hole chains grow as k grows → ring(0) is smallest, project k → k+1 (top-down).
    let is_hole = ring(0).is_hole;
    let mut seam_arc = vec![0.0_f32; m];
    if !is_hole {
        seam_arc[m - 1] = ring(m - 1).flank_seed_arc();
        for k in (0..m - 1).rev() {
            let p_inner = ring(k + 1).point_at(seam_arc[k + 1]);
            seam_arc[k] = ring(k).nearest_arc(p_inner);
        }
    } else {
        seam_arc[0] = ring(0).flank_seed_arc();
        for k in 1..m {
            let p_inner = ring(k - 1).point_at(seam_arc[k - 1]);
            seam_arc[k] = ring(k).nearest_arc(p_inner);
        }
    }

    // Walk k = 0..m-1: each ring walks around from `seam_arc[k]`, stops `cut` short, and bridges
    // diagonally to `seam_arc[k+1]` on the next ring. The final ring completes a full closed lap.
    let mut poly: Vec<P> = Vec::new();
    for k in 0..m {
        let r = ring(k);
        let start = seam_arc[k];
        if k + 1 < m {
            let cut = step.min(r.total * 0.25);
            let walk_len = (r.total - cut).max(0.0);
            if walk_len > 1e-4 {
                r.emit_forward(start, walk_len, &mut poly);
            } else {
                push_dedup(&mut poly, r.point_at(start));
            }
            // Bridge straight to the next ring's seam point (diagonal across the cut corridor).
            let next_p = ring(k + 1).point_at(seam_arc[k + 1]);
            push_dedup(&mut poly, next_p);
        } else {
            r.emit_forward(start, r.total, &mut poly);
        }
    }

    if poly.len() >= 2 {
        out.push(make_stroke(
            poly.into_iter().map(|(x, y)| pt(x, y)).collect(),
            PART_FILL,
        ));
    }
}

// --- Pattern 3: Straight lines at configurable angle ---------------------------------------------

fn fill_lines(ctx: &FillContext) -> Vec<Stroke> {
    let rings: Vec<Vec<P>> = ctx
        .inset_outline
        .iter()
        .flat_map(|shape| {
            shape
                .iter()
                .filter(|c| c.len() >= 3)
                .map(|c| c.iter().map(|&[x, y]| (x, y)).collect::<Vec<P>>())
        })
        .collect();
    if rings.is_empty() {
        return vec![];
    }
    let mut out = Vec::new();
    hatch::lines(&rings, ctx.step, ctx.angle_deg, &mut out);
    for s in &mut out {
        s.part = PART_FILL;
    }
    out
}

// --- Shared inset helper -------------------------------------------------------------------------

/// Inset normalized shapes by `dist` mm (> 0 shrinks outer boundaries and expands holes).
fn inset_shapes(source: &Shapes<[f32; 2]>, dist: f32) -> Shapes<[f32; 2]> {
    if dist <= 1e-6 {
        return source.clone();
    }
    let style = OutlineStyle::new(-dist).line_join(LineJoin::Round(JOIN_ROUND_RAD));
    source.outline(&style)
}

/// Collect successive inset levels `w/2 + k*step` for `k = 1, 2, …` until the region collapses.
fn collect_inset_levels(ctx: &FillContext) -> Vec<Shapes<[f32; 2]>> {
    let half_w = ctx.pen_width * 0.5;
    let mut levels = Vec::new();
    for k in 1..=MAX_INSET_LEVELS {
        let d = half_w + k as f32 * ctx.step;
        let inset = inset_shapes(ctx.source, d);
        if inset.is_empty() {
            break;
        }
        levels.push(inset);
    }
    levels
}

// --- Tight-corner & residual-center coverage pass ------------------------------------------------

/// Detect any points inside `inset_outline` not covered by the ink of `strokes` (at `pen_width`),
/// and emit clean touch-up strokes strictly inside `inset_outline` to fill them. Overdraw onto
/// neighbouring strokes is allowed; staying inside `inset_outline` guarantees zero bleed outside
/// the true shape boundary.
fn fill_uncovered_gaps(
    inset_outline: &Shapes<[f32; 2]>,
    strokes: &[Stroke],
    pen_width: f32,
    step: f32,
) -> Vec<Stroke> {
    let rings: Vec<Vec<P>> = inset_outline
        .iter()
        .flat_map(|shape| {
            shape
                .iter()
                .filter(|c| c.len() >= 3)
                .map(|c| c.iter().map(|&[x, y]| (x, y)).collect::<Vec<P>>())
        })
        .collect();
    if rings.is_empty() {
        return vec![];
    }

    let (mut xmin, mut ymin, mut xmax, mut ymax) = (
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    );
    for r in &rings {
        for &(x, y) in r {
            xmin = xmin.min(x);
            ymin = ymin.min(y);
            xmax = xmax.max(x);
            ymax = ymax.max(y);
        }
    }
    let bw = (xmax - xmin).max(0.0);
    let bh = (ymax - ymin).max(0.0);
    if bw <= 1e-4 || bh <= 1e-4 {
        return vec![];
    }

    let mut res = (pen_width / 6.0).max(0.02);
    let est_cells = ((bw / res).ceil() + 2.0) * ((bh / res).ceil() + 2.0);
    if est_cells > MAX_COV_CELLS as f32 {
        res *= (est_cells / MAX_COV_CELLS as f32).sqrt();
    }
    let gw = ((bw / res).ceil() as usize).max(1) + 2;
    let gh = ((bh / res).ceil() as usize).max(1) + 2;
    let ox = xmin - res;
    let oy = ymin - res;

    // 1. Scanline-rasterize `inset_outline` (even-odd) → `want`.
    let mut want = vec![false; gw * gh];
    let mut xs: Vec<f32> = Vec::new();
    for gy in 0..gh {
        let y = oy + (gy as f32 + 0.5) * res;
        if y < ymin || y > ymax {
            continue;
        }
        xs.clear();
        for ring in &rings {
            let n = ring.len();
            let mut j = n - 1;
            for i in 0..n {
                let (xi, yi) = ring[i];
                let (xj, yj) = ring[j];
                if (yi > y) != (yj > y) {
                    xs.push(xi + (y - yi) / (yj - yi) * (xj - xi));
                }
                j = i;
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let mut k = 0;
        while k + 1 < xs.len() {
            let gx0 = (((xs[k] - ox) / res - 0.5).ceil() as isize).clamp(0, gw as isize - 1);
            let gx1 = (((xs[k + 1] - ox) / res - 0.5).floor() as isize).clamp(0, gw as isize - 1);
            for gx in gx0..=gx1 {
                want[gy * gw + gx as usize] = true;
            }
            k += 2;
        }
    }

    // 2. Rasterize emitted strokes at radius `pen_width * 0.5 * 1.03` (3% slack prevents
    //    floating-point tangency noise at 0% overlap while keeping real corner/center gaps open).
    let mut covered = vec![false; gw * gh];
    let r_cov = pen_width * 0.5 * 1.03;
    for s in strokes {
        if s.points.is_empty() {
            continue;
        }
        if s.points.len() == 1 {
            let p = (s.points[0].x, s.points[0].y);
            mark_capsule(&mut covered, gw, gh, ox, oy, res, p, p, r_cov);
            continue;
        }
        for w in s.points.windows(2) {
            mark_capsule(
                &mut covered,
                gw,
                gh,
                ox,
                oy,
                res,
                (w[0].x, w[0].y),
                (w[1].x, w[1].y),
                r_cov,
            );
        }
    }

    // 3. Connected components of `want && !covered`.
    let mut gap: Vec<bool> = want
        .iter()
        .zip(covered.iter())
        .map(|(&w, &c)| w && !c)
        .collect();
    if !gap.iter().any(|&g| g) {
        return vec![];
    }

    let min_area = (pen_width * 0.06).powi(2);
    let cell_area = res * res;
    let min_cells = ((min_area / cell_area).ceil() as usize).max(1);

    let mut out = Vec::new();
    let mut queue = VecDeque::new();
    for start in 0..gw * gh {
        if !gap[start] {
            continue;
        }
        gap[start] = false;
        queue.push_back(start);
        let mut cells: Vec<(usize, usize)> = Vec::new();
        while let Some(idx) = queue.pop_front() {
            let (gx, gy) = (idx % gw, idx / gw);
            cells.push((gx, gy));
            for (nx, ny) in [
                (gx.wrapping_sub(1), gy),
                (gx + 1, gy),
                (gx, gy.wrapping_sub(1)),
                (gx, gy + 1),
            ] {
                if nx < gw && ny < gh {
                    let ni = ny * gw + nx;
                    if gap[ni] {
                        gap[ni] = false;
                        queue.push_back(ni);
                    }
                }
            }
        }
        if cells.len() < min_cells {
            continue;
        }
        emit_gap_component(
            &cells, &want, gw, gh, ox, oy, res, pen_width, step, &mut out,
        );
    }

    out
}

/// Convert one connected component of uncovered cells (all inside `want = inset_outline`) into
/// one or more clean touch-up strokes strictly inside `inset_outline`.
#[allow(clippy::too_many_arguments)]
fn emit_gap_component(
    cells: &[(usize, usize)],
    want: &[bool],
    gw: usize,
    gh: usize,
    ox: f32,
    oy: f32,
    res: f32,
    pen_width: f32,
    step: f32,
    out: &mut Vec<Stroke>,
) {
    let pts: Vec<P> = cells
        .iter()
        .map(|&(gx, gy)| (ox + (gx as f32 + 0.5) * res, oy + (gy as f32 + 0.5) * res))
        .collect();
    let n = pts.len() as f32;
    let (mx, my) = pts
        .iter()
        .fold((0.0, 0.0), |(ax, ay), &(x, y)| (ax + x, ay + y));
    let (mx, my) = (mx / n, my / n);

    // 2D covariance eigenvector → principal axis (ux, uy) and perpendicular (vx, vy).
    let (mut cxx, mut cxy, mut cyy) = (0.0_f32, 0.0_f32, 0.0_f32);
    for &(x, y) in &pts {
        let (dx, dy) = (x - mx, y - my);
        cxx += dx * dx;
        cxy += dx * dy;
        cyy += dy * dy;
    }
    let theta = 0.5 * (2.0 * cxy).atan2(cxx - cyy);
    let (ux, uy) = (theta.cos(), theta.sin());
    let (vx, vy) = (-uy, ux);

    let (mut tmin, mut tmax) = (f32::INFINITY, f32::NEG_INFINITY);
    let (mut smin, mut smax) = (f32::INFINITY, f32::NEG_INFINITY);
    let (mut p_tmin, mut p_tmax) = (pts[0], pts[0]);
    for &p in &pts {
        let (dx, dy) = (p.0 - mx, p.1 - my);
        let t = dx * ux + dy * uy;
        let s = dx * vx + dy * vy;
        if t < tmin {
            tmin = t;
            p_tmin = p;
        }
        if t > tmax {
            tmax = t;
            p_tmax = p;
        }
        smin = smin.min(s);
        smax = smax.max(s);
    }
    let span_t = tmax - tmin;
    let span_s = smax - smin;

    // Compact gap (e.g. a 90° corner diamond): one short stroke across the gap covers all of it.
    if span_t <= pen_width * 0.45 && span_s <= pen_width * 0.45 {
        let (a, b) = if dist2(p_tmin, p_tmax).sqrt() >= 0.04 * pen_width {
            (p_tmin, p_tmax)
        } else {
            // Single-cell or tiny cluster: pick the cell closest to centroid and make a tiny mark.
            let c = *pts
                .iter()
                .min_by(|a, b| {
                    dist2(**a, (mx, my))
                        .partial_cmp(&dist2(**b, (mx, my)))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .unwrap();
            let d = (pen_width * 0.04).min(res * 0.4);
            ((c.0 - ux * d, c.1 - uy * d), (c.0 + ux * d, c.1 + uy * d))
        };
        out.push(make_stroke(vec![pt(a.0, a.1), pt(b.0, b.1)], PART_FILL));
        return;
    }

    // Elongated or branching gap (residual center stripe, acute star tip, crescent): slice along
    // the principal axis into bins, split each bin into contiguous perpendicular runs, emit the
    // centerline point(s) of each run, and chain adjacent bins into smooth strokes.
    let bin_w = (step * 0.5).max(res * 1.5);
    let n_bins = ((span_t / bin_w).floor() as usize + 1).max(1);
    let mut bins: Vec<Vec<(f32, P)>> = vec![vec![]; n_bins];
    for &p in &pts {
        let (dx, dy) = (p.0 - mx, p.1 - my);
        let t = dx * ux + dy * uy;
        let s = dx * vx + dy * vy;
        let bi = (((t - tmin) / bin_w).floor() as usize).min(n_bins - 1);
        bins[bi].push((s, p));
    }

    let split_gap = res * 2.5;
    let mut bin_nodes: Vec<Vec<P>> = Vec::with_capacity(n_bins);
    for bin in &mut bins {
        bin.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut nodes = Vec::new();
        let mut i = 0;
        while i < bin.len() {
            let mut j = i + 1;
            while j < bin.len() && bin[j].0 - bin[j - 1].0 <= split_gap {
                j += 1;
            }
            let run = &bin[i..j];
            let s_lo = run[0].0;
            let s_hi = run[run.len() - 1].0;
            let width = s_hi - s_lo;
            if width <= pen_width * 0.85 {
                let target_s = 0.5 * (s_lo + s_hi);
                let mid = run
                    .iter()
                    .min_by(|a, b| {
                        (a.0 - target_s)
                            .abs()
                            .partial_cmp(&(b.0 - target_s).abs())
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .unwrap()
                    .1;
                nodes.push(mid);
            } else {
                // Wide pocket inside a very acute corner: sample multiple parallel lines across it.
                let count = ((width / step).ceil() as usize).max(2);
                for k in 0..count {
                    let frac = (k as f32 + 0.5) / count as f32;
                    let target_s = s_lo + frac * width;
                    let pick = run
                        .iter()
                        .min_by(|a, b| {
                            (a.0 - target_s)
                                .abs()
                                .partial_cmp(&(b.0 - target_s).abs())
                                .unwrap_or(std::cmp::Ordering::Equal)
                        })
                        .unwrap()
                        .1;
                    nodes.push(pick);
                }
            }
            i = j;
        }
        bin_nodes.push(nodes);
    }

    // Check whether a point lies inside `want` (used to ensure chained segments never cut corners
    // outside `inset_outline`).
    let in_want = |p: P| -> bool {
        let gx = ((p.0 - ox) / res).floor() as isize;
        let gy = ((p.1 - oy) / res).floor() as isize;
        gx >= 0
            && gy >= 0
            && (gx as usize) < gw
            && (gy as usize) < gh
            && want[gy as usize * gw + gx as usize]
    };

    // Chain nodes across consecutive bins greedily by nearest neighbour.
    let max_link = bin_w * 2.5;
    let max_link2 = max_link * max_link;
    let mut active: Vec<Vec<P>> = Vec::new();
    let mut finished: Vec<Vec<P>> = Vec::new();

    for nodes in bin_nodes {
        let mut used = vec![false; nodes.len()];
        let mut next_active: Vec<Vec<P>> = Vec::new();
        for mut chain in active {
            let tail = *chain.last().unwrap();
            let mut best: Option<(usize, f32)> = None;
            for (ni, &cand) in nodes.iter().enumerate() {
                if used[ni] {
                    continue;
                }
                let d2 = dist2(tail, cand);
                if d2 <= max_link2
                    && best.is_none_or(|(_, bd)| d2 < bd)
                    && in_want(((tail.0 + cand.0) * 0.5, (tail.1 + cand.1) * 0.5))
                {
                    best = Some((ni, d2));
                }
            }
            if let Some((ni, _)) = best {
                used[ni] = true;
                push_dedup(&mut chain, nodes[ni]);
                next_active.push(chain);
            } else {
                finished.push(chain);
            }
        }
        for (ni, &cand) in nodes.iter().enumerate() {
            if !used[ni] {
                next_active.push(vec![cand]);
            }
        }
        active = next_active;
    }
    finished.extend(active);

    // Emit simplified chains (single-point chains become tiny valid 2-point marks).
    for chain in finished {
        if chain.len() == 1 {
            let c = chain[0];
            let d = (pen_width * 0.04).min(res * 0.4);
            out.push(make_stroke(
                vec![
                    pt(c.0 - ux * d, c.1 - uy * d),
                    pt(c.0 + ux * d, c.1 + uy * d),
                ],
                PART_FILL,
            ));
            continue;
        }
        let flat: Vec<f32> = chain.iter().flat_map(|&(x, y)| [x, y]).collect();
        let simp = simplify(&flat, res * 0.6);
        let m = simp.len() / 2;
        if m >= 2 {
            let pts = (0..m).map(|k| pt(simp[2 * k], simp[2 * k + 1])).collect();
            out.push(make_stroke(pts, PART_FILL));
        }
    }
}

/// Rasterize segment `a→b` thickened by `radius` into `grid` (origin `ox, oy`, cell size `res`).
#[allow(clippy::too_many_arguments)]
fn mark_capsule(
    grid: &mut [bool],
    gw: usize,
    gh: usize,
    ox: f32,
    oy: f32,
    res: f32,
    a: P,
    b: P,
    radius: f32,
) {
    let x0 = ((a.0.min(b.0) - radius - ox) / res).floor().max(0.0) as usize;
    let x1 = (((a.0.max(b.0) + radius - ox) / res).ceil() as usize).min(gw - 1);
    let y0 = ((a.1.min(b.1) - radius - oy) / res).floor().max(0.0) as usize;
    let y1 = (((a.1.max(b.1) + radius - oy) / res).ceil() as usize).min(gh - 1);
    let r2 = radius * radius;
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let l2 = dx * dx + dy * dy;
    for gy in y0..=y1 {
        let cy = oy + (gy as f32 + 0.5) * res;
        let row = gy * gw;
        for gx in x0..=x1 {
            if grid[row + gx] {
                continue;
            }
            let cx = ox + (gx as f32 + 0.5) * res;
            let d2 = if l2 <= 1e-12 {
                (cx - a.0).powi(2) + (cy - a.1).powi(2)
            } else {
                let t = (((cx - a.0) * dx + (cy - a.1) * dy) / l2).clamp(0.0, 1.0);
                (cx - (a.0 + t * dx)).powi(2) + (cy - (a.1 + t * dy)).powi(2)
            };
            if d2 <= r2 {
                grid[row + gx] = true;
            }
        }
    }
}

// --- Tiny geometry utilities ---------------------------------------------------------------------

fn pt(x: f32, y: f32) -> Point {
    Point {
        x,
        y,
        pressure: 1.0,
    }
}

fn make_stroke(points: Vec<Point>, part: u16) -> Stroke {
    Stroke {
        points,
        pen: 0,
        reversible: true,
        group: 0,
        part,
        passes: 1,
    }
}

fn closed_stroke(contour: &[[f32; 2]], part: u16) -> Option<Stroke> {
    if contour.len() < 3 {
        return None;
    }
    let mut points: Vec<Point> = contour.iter().map(|&[x, y]| pt(x, y)).collect();
    points.push(points[0]);
    Some(make_stroke(points, part))
}

fn strip_closing(pts: &[Point]) -> &[Point] {
    if pts.len() >= 2 {
        let a = pts[0];
        let b = *pts.last().unwrap();
        if (a.x - b.x).hypot(a.y - b.y) < 1e-5 {
            return &pts[..pts.len() - 1];
        }
    }
    pts
}

fn dist2(a: P, b: P) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    dx * dx + dy * dy
}

fn push_dedup(out: &mut Vec<P>, p: P) {
    if out.last().is_none_or(|&q| dist2(q, p) > 1e-10) {
        out.push(p);
    }
}

fn signed_area(pts: &[P]) -> f32 {
    let n = pts.len();
    let mut a = 0.0;
    for i in 0..n {
        let (p, q) = (pts[i], pts[(i + 1) % n]);
        a += p.0 * q.1 - q.0 * p.1;
    }
    a * 0.5
}

fn point_in_ring(ring: &[P], x: f32, y: f32) -> bool {
    let n = ring.len();
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = ring[i];
        let (xj, yj) = ring[j];
        if (yi > y) != (yj > y) && x < xi + (y - yi) / (yj - yi) * (xj - xi) {
            inside = !inside;
        }
        j = i;
    }
    inside
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build normalized shapes from raw polygons.
    fn shapes_from(polys: &[Vec<[f32; 2]>]) -> Shapes<[f32; 2]> {
        let empty: Vec<Vec<[f32; 2]>> = Vec::new();
        polys
            .to_vec()
            .overlay(&empty, OverlayRule::Subject, FillRule::EvenOdd)
    }

    fn square(x0: f32, y0: f32, x1: f32, y1: f32) -> Vec<[f32; 2]> {
        vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    }

    fn bbox(strokes: &[Stroke]) -> (f32, f32, f32, f32) {
        let mut b = (
            f32::INFINITY,
            f32::INFINITY,
            f32::NEG_INFINITY,
            f32::NEG_INFINITY,
        );
        for s in strokes {
            for p in &s.points {
                b = (b.0.min(p.x), b.1.min(p.y), b.2.max(p.x), b.3.max(p.y));
            }
        }
        b
    }

    /// Measure fraction of sample points inside `inset_outline` covered within `pen_width/2` of
    /// at least one emitted stroke.
    fn coverage_fraction(
        inset_outline: &Shapes<[f32; 2]>,
        strokes: &[Stroke],
        pen_width: f32,
        sample_step: f32,
    ) -> f32 {
        let rings: Vec<Vec<P>> = inset_outline
            .iter()
            .flat_map(|sh| {
                sh.iter()
                    .map(|c| c.iter().map(|&[x, y]| (x, y)).collect::<Vec<P>>())
            })
            .collect();
        let (x0, y0, x1, y1) = bbox(strokes);
        let r2 = (pen_width * 0.5 + sample_step * 0.25).powi(2);
        let (mut total, mut hit) = (0usize, 0usize);
        let mut y = y0;
        while y <= y1 {
            let mut x = x0;
            while x <= x1 {
                // Even-odd parity across all rings.
                let mut inside = false;
                for ring in &rings {
                    if point_in_ring(ring, x, y) {
                        inside = !inside;
                    }
                }
                if inside {
                    total += 1;
                    let ok = strokes.iter().any(|s| {
                        s.points.windows(2).any(|w| {
                            let (ax, ay) = (w[0].x, w[0].y);
                            let (dx, dy) = (w[1].x - ax, w[1].y - ay);
                            let l2 = dx * dx + dy * dy;
                            let t = if l2 <= 1e-12 {
                                0.0
                            } else {
                                (((x - ax) * dx + (y - ay) * dy) / l2).clamp(0.0, 1.0)
                            };
                            (x - (ax + t * dx)).powi(2) + (y - (ay + t * dy)).powi(2) <= r2
                        })
                    });
                    if ok {
                        hit += 1;
                    }
                }
                x += sample_step;
            }
            y += sample_step;
        }
        if total == 0 {
            1.0
        } else {
            hit as f32 / total as f32
        }
    }

    #[test]
    fn outline_and_fill_respects_pen_width_with_no_bleed() {
        // 20×20 square with a 2 mm pen: every stroke point must stay inside [1, 19]×[1, 19] so
        // the ink never extends outside [0, 20]×[0, 20].
        let src = shapes_from(&[square(0.0, 0.0, 20.0, 20.0)]);
        for pattern in [
            FillPattern::Concentric,
            FillPattern::Spiral,
            FillPattern::Lines,
        ] {
            let out = outline_fill_shapes(&src, 2.0, 2.0, pattern, 45.0);
            assert!(!out.is_empty(), "{pattern:?} produced strokes");
            let (x0, y0, x1, y1) = bbox(&out);
            assert!(
                x0 >= 0.99 && y0 >= 0.99 && x1 <= 19.01 && y1 <= 19.01,
                "{pattern:?} bled past inset boundary: ({x0}, {y0})..({x1}, {y1})"
            );
            // Outline tagged part 1, fill tagged part 2.
            assert!(out.iter().any(|s| s.part == PART_OUTLINE));
            assert!(out.iter().any(|s| s.part == PART_FILL));
        }
    }

    #[test]
    fn fills_tight_corners_and_residual_centers_completely() {
        // 21.5×21.5 square with 2 mm pen and 0% overlap: has BOTH 90° corner diagonal gaps AND a
        // residual 1.5 mm center gap — all three patterns must achieve ~100% coverage inside R0.
        let src = shapes_from(&[square(0.0, 0.0, 21.5, 21.5)]);
        let r0 = inset_shapes(&src, 1.0);
        for pattern in [
            FillPattern::Concentric,
            FillPattern::Spiral,
            FillPattern::Lines,
        ] {
            let out = outline_fill_shapes(&src, 2.0, 2.0, pattern, 30.0);
            let cov = coverage_fraction(&r0, &out, 2.0, 0.25);
            assert!(
                cov > 0.99,
                "{pattern:?} left uncovered gaps (coverage = {cov:.3})"
            );
        }
    }

    #[test]
    fn spiral_links_concentric_rings_into_one_continuous_stroke() {
        // 20×20 square with 2 mm pen and 20% overlap (step = 1.6 mm):
        // Concentric produces multiple closed fill loops; Spiral links them into ONE spiral stroke.
        let src = shapes_from(&[square(0.0, 0.0, 20.0, 20.0)]);
        let conc = outline_fill_shapes(&src, 2.0, 1.6, FillPattern::Concentric, 0.0);
        let spir = outline_fill_shapes(&src, 2.0, 1.6, FillPattern::Spiral, 0.0);
        let conc_fill = conc.iter().filter(|s| s.part == PART_FILL).count();
        let spir_fill = spir.iter().filter(|s| s.part == PART_FILL).count();
        assert!(
            conc_fill >= 4,
            "concentric should have >= 4 nested rings (got {conc_fill})"
        );
        assert!(
            spir_fill < conc_fill,
            "spiral should consolidate rings into fewer continuous strokes (spiral={spir_fill}, concentric={conc_fill})"
        );
    }

    #[test]
    fn overlap_controls_fill_density() {
        let src = shapes_from(&[square(0.0, 0.0, 30.0, 30.0)]);
        let loose = outline_fill_shapes(&src, 2.0, 2.0, FillPattern::Lines, 0.0);
        let tight = outline_fill_shapes(&src, 2.0, 1.0, FillPattern::Lines, 0.0);
        assert!(
            tight.len() > loose.len(),
            "higher overlap (smaller step) should emit more fill lines"
        );
    }

    #[test]
    fn lines_pattern_honours_angle() {
        let src = shapes_from(&[square(0.0, 0.0, 20.0, 20.0)]);
        let horiz = outline_fill_shapes(&src, 2.0, 2.0, FillPattern::Lines, 0.0);
        let vert = outline_fill_shapes(&src, 2.0, 2.0, FillPattern::Lines, 90.0);
        let h_segs: Vec<&Stroke> = horiz
            .iter()
            .filter(|s| s.part == PART_FILL && s.points.len() == 2)
            .collect();
        let v_segs: Vec<&Stroke> = vert
            .iter()
            .filter(|s| s.part == PART_FILL && s.points.len() == 2)
            .collect();
        assert!(!h_segs.is_empty() && !v_segs.is_empty());
        assert!(h_segs
            .iter()
            .all(|s| (s.points[0].y - s.points[1].y).abs() < 1e-3));
        assert!(v_segs
            .iter()
            .all(|s| (s.points[0].x - s.points[1].x).abs() < 1e-3));
    }

    #[test]
    fn handles_holes_and_acute_triangle() {
        // Donut (outer 30×30, hole 12×12) — hole must stay clear of ink (no stroke inside [10,20]).
        let donut = shapes_from(&[square(0.0, 0.0, 30.0, 30.0), square(9.0, 9.0, 21.0, 21.0)]);
        for pattern in [
            FillPattern::Concentric,
            FillPattern::Spiral,
            FillPattern::Lines,
        ] {
            let out = outline_fill_shapes(&donut, 2.0, 1.7, pattern, 45.0);
            assert!(!out.is_empty());
            for s in &out {
                for p in &s.points {
                    // Hole is [9,21]×[9,21]; with pen radius 1 mm, every stroke point must stay at
                    // Euclidean distance >= 1 mm from the hole (round joins trace a radius-1 arc
                    // around the hole's corners).
                    let dx = (9.0 - p.x).max(0.0).max(p.x - 21.0);
                    let dy = (9.0 - p.y).max(0.0).max(p.y - 21.0);
                    let dist_to_hole = dx.hypot(dy);
                    assert!(
                        dist_to_hole >= 0.98,
                        "{pattern:?} came too close to hole at ({}, {}) (dist = {dist_to_hole})",
                        p.x,
                        p.y
                    );
                }
            }
        }

        // Sharp acute triangle (base 14 mm, height 30 mm) — tip corner must be filled without bleed.
        let tri = shapes_from(&[vec![[0.0, 0.0], [14.0, 0.0], [7.0, 30.0]]]);
        let r0 = inset_shapes(&tri, 1.0);
        for pattern in [
            FillPattern::Concentric,
            FillPattern::Spiral,
            FillPattern::Lines,
        ] {
            let out = outline_fill_shapes(&tri, 2.0, 1.8, pattern, 0.0);
            let cov = coverage_fraction(&r0, &out, 2.0, 0.25);
            assert!(
                cov > 0.98,
                "{pattern:?} on acute triangle left gaps (coverage = {cov:.3})"
            );
        }
    }
}
