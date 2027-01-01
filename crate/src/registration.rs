//! Camera registration compute: find printed registration marks in an RGBA frame, compare frames,
//! solve/decompose a 3-point affine, and fit the 2x2 camera-pixel -> head-mm matrix.
//! Pure functions on flat buffers; the TS side marshals (see `src/core/wasm/registration.ts`).

use crate::raster::Grid;

pub const SQUARE: u8 = 0;
pub const CORNER: u8 = 1;

/// A detected mark; `x`/`y` in px (pixel centre = +0.5), `area_mm2` 0 when the scale is unknown.
#[derive(Debug, Clone, PartialEq)]
pub struct Mark {
    pub kind: u8,
    pub x: f64,
    pub y: f64,
    pub area_mm2: f64,
}

const MIN_PX: usize = 30;
/// Unknown scale: a square smaller than this is mat grain, not the 6 mm square - which covers
/// 400 px even at the coarsest plausible camera scale (0.3 mm/px, `MM_PER_PX_RANGE` in TS).
const MIN_SQUARE_PX_UNSCALED: f64 = 400.0;
/// Corner pass: darker than the surroundings by this much (inkness 0..1) after averaging along a line.
const LINE_CONTRAST: f32 = 0.04;
/// ...and, lightly smoothed, by this share of it - trims the line averaging's spill beside the arms.
const FINE_SHARE: f32 = 0.5;

/// Box mean of `v` over (2rx+1) x (2ry+1), clipped at the frame edge.
fn box_mean(v: &[f32], w: usize, h: usize, rx: usize, ry: usize) -> Vec<f32> {
    let iw = w + 1;
    let mut integ = vec![0.0f64; iw * (h + 1)];
    for y in 0..h {
        let mut row = 0.0;
        for x in 0..w {
            row += v[y * w + x] as f64;
            integ[(y + 1) * iw + x + 1] = integ[y * iw + x + 1] + row;
        }
    }
    let mut out = vec![0.0f32; w * h];
    for y in 0..h {
        let (y0, y1) = (y.saturating_sub(ry), (y + ry + 1).min(h));
        for x in 0..w {
            let (x0, x1) = (x.saturating_sub(rx), (x + rx + 1).min(w));
            let sum = integ[y1 * iw + x1] - integ[y0 * iw + x1] - integ[y1 * iw + x0]
                + integ[y0 * iw + x0];
            out[y * w + x] = (sum / ((x1 - x0) * (y1 - y0)) as f64) as f32;
        }
    }
    out
}

/// Dark marks, two passes, each keeping only its own kind. Square pass: pixels markedly darker than a wide neighbourhood (handles
/// vignetting / uneven lighting). Corner pass, for glittery holo stock whose dark patches are as
/// dark as the ink: average along rows and along columns first (the L's arms survive, glitter
/// averages out), then compare with a narrow neighbourhood (broad dark patches cancel). Blobs are
/// classified by shape: a filled square (compactness ~1) or an L-shaped corner mark (thin arms,
/// compactness ~0.2). Blobs touching the frame border are dropped (cut off, centroid biased).
pub fn find_marks(rgba: &[u8], w: usize, h: usize, mm_per_px: f64) -> Vec<Mark> {
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return vec![];
    }
    let grid = Grid::build(rgba, w, h, w as f32, h as f32, false);
    let ink: Vec<f32> = (0..w * h).map(|i| grid.at(i % w, i / w)).collect();

    // ponytail: fixed threshold 0.15 / window max(w,h)/4 - retune on real frames if the camera is too flat.
    // Close up the square fills half the window and drags a plain mean up to its own level, so the
    // background is the mean of the paper only: re-averaged without the ink found so far.
    let r = w.max(h) / 4;
    // Printed grain / sensor noise: compare a lightly smoothed ink, or the mask frays into crumbs.
    let soft = box_mean(&ink, w, h, 1, 1);
    let mut bg = box_mean(&ink, w, h, r, r);
    let mut mask: Vec<bool> = soft.iter().zip(&bg).map(|(i, m)| i - m > 0.15).collect();
    for _ in 0..3 {
        let paper: Vec<f32> = (0..w * h)
            .map(|i| if mask[i] { 0.0 } else { ink[i] })
            .collect();
        let share: Vec<f32> = mask.iter().map(|&m| if m { 0.0 } else { 1.0 }).collect();
        let (sum, n) = (box_mean(&paper, w, h, r, r), box_mean(&share, w, h, r, r));
        for i in 0..w * h {
            if n[i] > 0.1 {
                bg[i] = sum[i] / n[i];
            }
        }
        mask = soft.iter().zip(&bg).map(|(i, m)| i - m > 0.15).collect();
    }
    let mut out: Vec<Mark> = blobs(&mask, w, h, mm_per_px)
        .into_iter()
        .filter(|m| m.kind == SQUARE)
        .collect();

    // ponytail: line length w/24 and neighbourhood w/12 tuned on 240 px holo frames (SK-720T, 2026-11-17).
    let (len, near) = ((w / 24).max(2), (w / 12).max(4));
    let along_x = box_mean(&ink, w, h, len, 1);
    let along_y = box_mean(&ink, w, h, 1, len);
    let narrow = box_mean(&ink, w, h, near, near);
    let fine = box_mean(&ink, w, h, 1, 1);
    let mask: Vec<bool> = (0..w * h)
        .map(|i| {
            along_x[i].max(along_y[i]) - narrow[i] > LINE_CONTRAST
                && fine[i] - narrow[i] > LINE_CONTRAST * FINE_SHARE
        })
        .collect();
    out.extend(
        blobs(&mask, w, h, mm_per_px)
            .into_iter()
            .filter(|m| m.kind == CORNER),
    );
    out
}

/// Connected blobs of `mask`, classified.
fn blobs(mask: &[bool], w: usize, h: usize, mm_per_px: f64) -> Vec<Mark> {
    let mut seen = vec![false; w * h];
    let mut out = vec![];
    let mut stack = vec![];
    for start in 0..w * h {
        if !mask[start] || seen[start] {
            continue;
        }
        seen[start] = true;
        stack.push(start);
        let mut px = vec![];
        let mut border = false;
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            border |= x == 0 || y == 0 || x == w - 1 || y == h - 1;
            px.push(i);
            let mut push = |j: usize| {
                if mask[j] && !seen[j] {
                    seen[j] = true;
                    stack.push(j);
                }
            };
            if x > 0 {
                push(i - 1);
            }
            if x + 1 < w {
                push(i + 1);
            }
            if y > 0 {
                push(i - w);
            }
            if y + 1 < h {
                push(i + w);
            }
        }
        if border || px.len() < MIN_PX {
            continue;
        }
        let at = |i: usize| ((i % w) as f64 + 0.5, (i / w) as f64 + 0.5);
        let n = px.len() as f64;
        let (cx, cy) = (
            px.iter().map(|&i| at(i).0).sum::<f64>() / n,
            px.iter().map(|&i| at(i).1).sum::<f64>() / n,
        );
        let (mut m20, mut m02, mut m11) = (0.0, 0.0, 0.0);
        for &i in &px {
            let (x, y) = at(i);
            m20 += (x - cx) * (x - cx);
            m02 += (y - cy) * (y - cy);
            m11 += (x - cx) * (y - cy);
        }
        let (m20, m02, m11) = (m20 / n, m02 / n, m11 / n);
        let det = m20 * m02 - m11 * m11;
        if det <= 0.0 {
            continue;
        }
        let c = n / (12.0 * det.sqrt());
        let area_mm2 = n * mm_per_px * mm_per_px;
        let known = mm_per_px > 0.0;
        let square_size = if known {
            (23.0..=49.0).contains(&area_mm2)
        } else {
            n >= MIN_SQUARE_PX_UNSCALED
        };
        let kind = if (0.8..=1.25).contains(&c) && square_size {
            SQUARE
        // Corner ~14 mm² printed; on holo stock the corner pass's mask runs up to ~1.4x that.
        } else if (0.12..=0.35).contains(&c) && (!known || (11.0..=28.0).contains(&area_mm2)) {
            CORNER
        } else {
            continue;
        };
        out.push(Mark {
            kind,
            x: cx,
            y: cy,
            area_mm2: if known { area_mm2 } else { 0.0 },
        });
    }
    out
}

/// Mean absolute luma difference of two equal-sized RGBA frames (0..255); unequal length -> inf.
pub fn frame_diff(a: &[u8], b: &[u8]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return f64::INFINITY;
    }
    let luma = |p: &[u8; 4]| 0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64;
    let sum: f64 = a
        .as_chunks::<4>()
        .0
        .iter()
        .zip(b.as_chunks::<4>().0)
        .map(|(p, q)| (luma(p) - luma(q)).abs())
        .sum();
    sum / (a.len() / 4) as f64
}

/// Affine mapping three points `src` -> `dst` (`x0,y0,x1,y1,x2,y2`): `[a,b,c,d,e,f]` with
/// `x' = a x + b y + c`, `y' = d x + e y + f`. Collinear sources -> `None`.
pub fn solve_affine(src: &[f64; 6], dst: &[f64; 6]) -> Option<[f64; 6]> {
    let (x0, y0, x1, y1, x2, y2) = (src[0], src[1], src[2], src[3], src[4], src[5]);
    let det = x0 * (y1 - y2) - y0 * (x1 - x2) + (x1 * y2 - x2 * y1);
    if det.abs() < 1e-12 {
        return None;
    }
    // Solve [x y 1]·[p q r]ᵀ = t for each target coordinate (Cramer's rule).
    let solve = |t0: f64, t1: f64, t2: f64| {
        let p = (t0 * (y1 - y2) - y0 * (t1 - t2) + (t1 * y2 - t2 * y1)) / det;
        let q = (x0 * (t1 - t2) - t0 * (x1 - x2) + (x1 * t2 - x2 * t1)) / det;
        let r =
            (x0 * (y1 * t2 - y2 * t1) - y0 * (x1 * t2 - x2 * t1) + t0 * (x1 * y2 - x2 * y1)) / det;
        [p, q, r]
    };
    let [a, b, c] = solve(dst[0], dst[2], dst[4]);
    let [d, e, f] = solve(dst[1], dst[3], dst[5]);
    Some([a, b, c, d, e, f])
}

/// QR-decompose the linear part: `[rot_deg, sx, sy, shear_deg, mirrored(0|1)]`.
pub fn affine_strain(m: &[f64; 6]) -> [f64; 5] {
    let (a, b, d, e) = (m[0], m[1], m[3], m[4]);
    let sx = a.hypot(d);
    let det = a * e - b * d;
    let k = (a * b + d * e) / sx;
    let sy = det.abs() / sx;
    [
        d.atan2(a).to_degrees(),
        sx,
        sy,
        (k / sy).atan().to_degrees(),
        if det < 0.0 { 1.0 } else { 0.0 },
    ]
}

/// Camera matrix `J = [a,b,c,d]` (row-wise) with `J · du_i = dh_i` for two probe moves
/// (`du = [du0x,du0y,du1x,du1y]`, same for `dh`); singular probes -> `None`.
pub fn fit_camera(du: &[f64; 4], dh: &[f64; 4]) -> Option<[f64; 4]> {
    // U = [du0 du1] as columns, H likewise; J = H · U⁻¹.
    let det = du[0] * du[3] - du[2] * du[1];
    if det.abs() < 1e-12 {
        return None;
    }
    let inv = [du[3] / det, -du[2] / det, -du[1] / det, du[0] / det];
    Some([
        dh[0] * inv[0] + dh[2] * inv[2],
        dh[0] * inv[1] + dh[2] * inv[3],
        dh[1] * inv[0] + dh[3] * inv[2],
        dh[1] * inv[1] + dh[3] * inv[3],
    ])
}

/// Apply radial Brown-Conrady lens undistortion to an RGBA frame using bilinear sampling.
/// Normalized coordinates use half-diagonal `r_norm = hypot(w, h) / 2` centered at `(w/2, h/2)`
/// so `r <= 1` everywhere including corners: `r_d = r_u * (1 + k1 * r_u^2 + k2 * r_u^4)`.
/// Negative `k1` corrects barrel distortion. Pixels that map outside the source frame are
/// written as transparent black `[0, 0, 0, 0]`.
pub fn undistort_rgba(rgba: &[u8], w: usize, h: usize, k1: f64, k2: f64) -> Vec<u8> {
    let expected = w * h * 4;
    if w == 0 || h == 0 || rgba.len() < expected {
        return vec![];
    }
    if k1.abs() < 1e-12 && k2.abs() < 1e-12 {
        return rgba[..expected].to_vec();
    }
    let (cx, cy) = (w as f64 * 0.5, h as f64 * 0.5);
    let r_norm = (w as f64).hypot(h as f64) * 0.5;
    let inv_r = 1.0 / r_norm;
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;
    let mut out = vec![0u8; expected];

    for y in 0..h {
        let yn = (y as f64 + 0.5 - cy) * inv_r;
        let yn2 = yn * yn;
        let row = y * w * 4;
        for x in 0..w {
            let xn = (x as f64 + 0.5 - cx) * inv_r;
            let r2 = xn * xn + yn2;
            let factor = 1.0 + (k1 + k2 * r2) * r2;
            let deriv = 1.0 + (3.0 * k1 + 5.0 * k2 * r2) * r2;
            // Reject folded regions where radial mapping turns non-monotonic (extreme negative k1).
            if factor <= 0.0 || deriv <= 0.0 {
                continue;
            }
            let sx = cx + xn * factor * r_norm - 0.5;
            let sy = cy + yn * factor * r_norm - 0.5;
            if sx < 0.0 || sy < 0.0 || sx > max_x || sy > max_y {
                continue;
            }
            let x0 = sx.floor() as usize;
            let y0 = sy.floor() as usize;
            let x1 = (x0 + 1).min(w - 1);
            let y1 = (y0 + 1).min(h - 1);
            let fx = sx - x0 as f64;
            let fy = sy - y0 as f64;
            let w00 = (1.0 - fx) * (1.0 - fy);
            let w10 = fx * (1.0 - fy);
            let w01 = (1.0 - fx) * fy;
            let w11 = fx * fy;
            let i00 = (y0 * w + x0) * 4;
            let i10 = (y0 * w + x1) * 4;
            let i01 = (y1 * w + x0) * 4;
            let i11 = (y1 * w + x1) * 4;
            let dst = row + x * 4;
            for c in 0..4 {
                let v = rgba[i00 + c] as f64 * w00
                    + rgba[i10 + c] as f64 * w10
                    + rgba[i01 + c] as f64 * w01
                    + rgba[i11 + c] as f64 * w11;
                out[dst + c] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn white(_: usize, _: usize) -> u8 {
        255
    }

    fn img(
        w: usize,
        h: usize,
        ink: impl Fn(f64, f64) -> bool,
        bg: impl Fn(usize, usize) -> u8,
    ) -> Vec<u8> {
        let mut v = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                let g = if ink(x as f64 + 0.5, y as f64 + 0.5) {
                    20
                } else {
                    bg(x, y)
                };
                v.extend_from_slice(&[g, g, g, 255]);
            }
        }
        v
    }

    fn rotated_square(cx: f64, cy: f64, side: f64, deg: f64) -> impl Fn(f64, f64) -> bool {
        let (s, c) = deg.to_radians().sin_cos();
        move |x, y| {
            let (dx, dy) = (x - cx, y - cy);
            let (u, v) = (dx * c + dy * s, -dx * s + dy * c);
            u.abs() <= side / 2.0 && v.abs() <= side / 2.0
        }
    }

    fn l_shape(x0: f64, y0: f64, arm: f64, t: f64) -> impl Fn(f64, f64) -> bool {
        move |x, y| {
            x >= x0 && y >= y0 && ((x < x0 + arm && y < y0 + t) || (x < x0 + t && y < y0 + arm))
        }
    }

    #[test]
    fn finds_square_centroid() {
        let m = find_marks(
            &img(400, 300, rotated_square(200.0, 150.0, 60.0, 5.0), white),
            400,
            300,
            0.1,
        );
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].kind, SQUARE);
        assert!((m[0].x - 200.0).abs() < 0.5 && (m[0].y - 150.0).abs() < 0.5);
        assert!((m[0].area_mm2 - 36.0).abs() < 4.0);
    }

    #[test]
    fn finds_corner_mark() {
        let m = find_marks(
            &img(400, 300, l_shape(100.0, 80.0, 94.0, 10.0), white),
            400,
            300,
            0.1,
        );
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].kind, CORNER);
        // analytic centroid of the L: 100 + 48380/1780, 80 + 48380/1780
        let c = 48380.0 / 1780.0;
        assert!(
            (m[0].x - (100.0 + c)).abs() < 0.5 && (m[0].y - (80.0 + c)).abs() < 0.5,
            "{:?} vs {c}",
            m[0]
        );
    }

    #[test]
    fn finds_corner_on_holo_stock() {
        // Holo foil: broad patches as dark as the ink right beside the arm, glitter on top.
        let ink = l_shape(100.0, 80.0, 94.0, 10.0);
        let mut v = vec![];
        let mut seed = 7u32;
        for y in 0..300 {
            for x in 0..400 {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let glitter = (seed >> 24) as f64 / 255.0 * 50.0 - 25.0;
                let patch = (110..200).contains(&x) && (40..75).contains(&y);
                let base = if ink(x as f64 + 0.5, y as f64 + 0.5) {
                    95.0
                } else if patch {
                    100.0
                } else {
                    135.0
                };
                let g = (base + glitter).clamp(0.0, 255.0) as u8;
                v.extend_from_slice(&[g, g, g, 255]);
            }
        }
        let m = find_marks(&v, 400, 300, 0.1);
        let corners: Vec<_> = m.iter().filter(|m| m.kind == CORNER).collect();
        assert_eq!(corners.len(), 1, "{m:?}");
        let c = 48380.0 / 1780.0;
        let err = (corners[0].x - (100.0 + c)).hypot(corners[0].y - (80.0 + c));
        assert!(err < 3.0, "{:?} off by {err}", corners[0]);
    }

    #[test]
    fn finds_a_grainy_square_filling_the_view() {
        // SK-720T close-up: the 6 mm square is a third of the 240 px frame, dim grey paper, the
        // print and sensor grain as strong as half the contrast.
        let sq = rotated_square(70.0, 125.0, 80.0, 0.0);
        let mut v = vec![];
        let mut seed = 11u32;
        for y in 0..240 {
            for x in 0..240 {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let grain = (seed >> 24) as f64 / 255.0 * 80.0 - 40.0;
                let base = if sq(x as f64 + 0.5, y as f64 + 0.5) {
                    105.0
                } else {
                    175.0
                };
                let g = (base + grain).clamp(0.0, 255.0) as u8;
                v.extend_from_slice(&[g, g, g, 255]);
            }
        }
        let m = find_marks(&v, 240, 240, 0.0);
        let sq: Vec<_> = m.iter().filter(|m| m.kind == SQUARE).collect();
        assert_eq!(sq.len(), 1, "{m:?}");
        assert!(
            (sq[0].x - 70.0).abs() < 1.0 && (sq[0].y - 125.0).abs() < 1.0,
            "{:?}",
            sq[0]
        );
    }

    #[test]
    fn ignores_blobs_touching_the_border() {
        let m = find_marks(
            &img(400, 300, rotated_square(5.0, 150.0, 60.0, 0.0), white),
            400,
            300,
            0.1,
        );
        assert!(m.is_empty());
    }

    #[test]
    fn survives_a_vignette() {
        let bg = |x: usize, _: usize| (230.0 - 170.0 * x as f64 / 399.0) as u8;
        let m = find_marks(
            &img(400, 300, rotated_square(80.0, 150.0, 60.0, 0.0), bg),
            400,
            300,
            0.1,
        );
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].kind, SQUARE);
    }

    #[test]
    fn ignores_mat_grain_when_scale_unknown() {
        let a = img(400, 300, rotated_square(200.0, 150.0, 8.0, 0.0), white);
        assert!(find_marks(&a, 400, 300, 0.0).is_empty());
    }

    #[test]
    fn rejects_wrong_size_when_scale_known() {
        let a = img(400, 300, rotated_square(200.0, 150.0, 30.0, 0.0), white);
        assert!(find_marks(&a, 400, 300, 0.1).is_empty());
        assert_eq!(find_marks(&a, 400, 300, 0.0).len(), 1);
    }

    #[test]
    fn frame_diff_is_zero_for_identical_frames() {
        let a = img(40, 30, rotated_square(20.0, 15.0, 10.0, 0.0), white);
        assert_eq!(frame_diff(&a, &a), 0.0);
        assert_eq!(frame_diff(&a, &a[4..]), f64::INFINITY);
    }

    #[test]
    fn solves_known_affine() {
        let (s, c) = 1.5f64.to_radians().sin_cos();
        let (sx, sy) = (1.003, -0.998);
        let m = [c * sx, -s * sy, 40.0, s * sx, c * sy, 300.0];
        let src = [12.64, 12.65, 284.92, 12.36, 12.36, 197.93];
        let ap = |x: f64, y: f64| (m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]);
        let (p0, p1, p2) = (ap(src[0], src[1]), ap(src[2], src[3]), ap(src[4], src[5]));
        let got = solve_affine(&src, &[p0.0, p0.1, p1.0, p1.1, p2.0, p2.1]).unwrap();
        for i in 0..6 {
            assert!((got[i] - m[i]).abs() < 1e-9, "coef {i}");
        }
        let [rot, ssx, ssy, shear, mir] = affine_strain(&got);
        assert!(
            (rot - 1.5).abs() < 1e-9 && (ssx - 1.003).abs() < 1e-9 && (ssy - 0.998).abs() < 1e-9
        );
        assert!(shear.abs() < 1e-9 && mir == 1.0);
    }

    #[test]
    fn solve_affine_rejects_collinear_points() {
        assert!(solve_affine(&[0., 0., 1., 1., 2., 2.], &[0.; 6]).is_none());
    }

    #[test]
    fn fits_camera_matrix() {
        let j = [0.12, 0.01, -0.01, 0.12];
        let det = j[0] * j[3] - j[1] * j[2];
        let inv = [j[3] / det, -j[1] / det, -j[2] / det, j[0] / det];
        let du_of = |h: [f64; 2]| [inv[0] * h[0] + inv[1] * h[1], inv[2] * h[0] + inv[3] * h[1]];
        let (a, b) = (du_of([3.0, 0.0]), du_of([0.0, 3.0]));
        let got = fit_camera(&[a[0], a[1], b[0], b[1]], &[3.0, 0.0, 0.0, 3.0]).unwrap();
        for i in 0..4 {
            assert!((got[i] - j[i]).abs() < 1e-9, "coef {i}");
        }
    }

    #[test]
    fn undistort_rgba_identity_and_barrel_straightening() {
        let (w, h) = (81, 61);
        let orig = img(w, h, rotated_square(40.5, 30.5, 20.0, 0.0), white);
        assert_eq!(undistort_rgba(&orig, w, h, 0.0, 0.0), orig);

        // Synthesize a barrel-distorted image of a vertical line at x = 60.5 (k1 = -0.25):
        // with half-diagonal normalization (r <= 1 everywhere), k1 = -0.25 is monotonic across
        // the entire frame with no fold circle.
        let k1 = -0.25;
        let (cx, cy) = (w as f64 * 0.5, h as f64 * 0.5);
        let r_norm = (w as f64).hypot(h as f64) * 0.5;
        let mut distorted = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let xd = (x as f64 + 0.5 - cx) / r_norm;
                let yd = (y as f64 + 0.5 - cy) / r_norm;
                let rd = xd.hypot(yd);
                let mut ru = rd;
                for _ in 0..8 {
                    let f = ru * (1.0 + k1 * ru * ru) - rd;
                    let df = 1.0 + 3.0 * k1 * ru * ru;
                    if df.abs() < 1e-9 {
                        break;
                    }
                    ru -= f / df;
                }
                let scale = if rd > 1e-9 { ru / rd } else { 1.0 };
                let ux = cx + xd * scale * r_norm;
                let dark = (ux - 60.5).abs() < 1.5;
                let g = if dark { 20 } else { 255 };
                let i = (y * w + x) * 4;
                distorted[i..i + 4].copy_from_slice(&[g, g, g, 255]);
            }
        }
        let rect = undistort_rgba(&distorted, w, h, k1, 0.0);
        // Check that pixels near the top (y=10) and center (y=30) both land back on x=60.5.
        for &y in &[10usize, 30, 50] {
            let mut sum_w = 0.0;
            let mut sum_x = 0.0;
            for x in 0..w {
                let i = (y * w + x) * 4;
                if rect[i + 3] == 0 {
                    continue;
                }
                let dark = 255.0 - rect[i] as f64;
                sum_w += dark;
                sum_x += dark * (x as f64 + 0.5);
            }
            assert!(sum_w > 0.0, "row {y} has dark line");
            let mean_x = sum_x / sum_w;
            assert!((mean_x - 60.5).abs() < 0.5, "row {y} mean_x={mean_x}");
        }
    }
}
