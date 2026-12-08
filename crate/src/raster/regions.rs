//! Per-image area overrides and exclusions (`Params.regions`).
//!
//! An image can carry an ordered list of normalized (`0..1`) regions in element-local space:
//! - `mode = "method"`: trace the image inside that region using its own method + parameters.
//! - `mode = "exclude"`: suppress all tracing inside that region.
//!
//! Regions stack bottom-to-top: later enabled regions override earlier ones, and every enabled
//! region carves out of the base image. Each layer runs on its own masked [`Grid`] (pixels outside
//! its effective polygon domain become paper, after applying that layer's `invert`) and its output
//! strokes are then clipped to the exact polygon domain via [`crate::clip::clip_to_polygon`], so
//! neither continuous methods (`scanlines`, `spiral`) nor smoothing overshoot can leak across
//! boundaries or into excluded areas.

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::float::single::SingleFloatOverlay;
use i_overlay::i_shape::base::data::Shapes;
use serde::Deserialize;

use super::{run_method, Grid, Params};
use crate::clip::clip_to_polygon;
use crate::geom::Stroke;
use crate::poly::P;

/// Padding (mm) added to the outer image box (and to region edges sitting flush on 0 or 1) so
/// strokes touching the image edge aren't clipped away by exact-boundary floating-point jitter.
const EDGE_PAD_MM: f32 = 0.5;
const ELLIPSE_SEGS: usize = 64;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum RegionShape {
    Rect { x: f32, y: f32, w: f32, h: f32 },
    Ellipse { cx: f32, cy: f32, rx: f32, ry: f32 },
    Polygon { points: Vec<RegionPt> },
}

#[derive(Deserialize, Clone, Debug)]
pub struct RegionPt {
    pub x: f32,
    pub y: f32,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct RegionSpec {
    /// `"method"` (apply this region's method inside its shape) or `"exclude"` (suppress strokes).
    pub mode: String,
    pub enabled: bool,
    pub shape: Option<RegionShape>,

    // Method parameters (same schema & defaults as `Params`).
    pub method: String,
    pub invert: bool,
    pub seed: u32,
    pub passes: u32,
    pub threshold: u32,
    pub simplify_tol: f32,
    pub min_area: f32,
    pub spacing: f32,
    pub angle: f32,
    pub levels: u32,
    pub amplitude: f32,
    pub frequency: f32,
    pub pressure_contrast: f32,
    pub detail: f32,
    pub flow_steps: u32,
    pub fill_pattern: String,
    pub fill_overlap: f32,
}

impl Default for RegionSpec {
    fn default() -> Self {
        let d = Params::default();
        RegionSpec {
            mode: "method".into(),
            enabled: true,
            shape: None,
            method: d.method,
            invert: d.invert,
            seed: d.seed,
            passes: d.passes,
            threshold: d.threshold,
            simplify_tol: d.simplify_tol,
            min_area: d.min_area,
            spacing: d.spacing,
            angle: d.angle,
            levels: d.levels,
            amplitude: d.amplitude,
            frequency: d.frequency,
            pressure_contrast: d.pressure_contrast,
            detail: d.detail,
            flow_steps: d.flow_steps,
            fill_pattern: d.fill_pattern,
            fill_overlap: d.fill_overlap,
        }
    }
}

impl RegionSpec {
    /// Build a [`Params`] struct for running this region's method (inheriting box dims and active
    /// pen width from the parent image).
    fn to_params(&self, base: &Params) -> Params {
        Params {
            method: self.method.clone(),
            target_w_mm: base.target_w_mm,
            target_h_mm: base.target_h_mm,
            invert: self.invert,
            seed: self.seed,
            passes: self.passes,
            threshold: self.threshold,
            simplify_tol: self.simplify_tol,
            min_area: self.min_area,
            spacing: self.spacing,
            angle: self.angle,
            levels: self.levels,
            amplitude: self.amplitude,
            frequency: self.frequency,
            pressure_contrast: self.pressure_contrast,
            detail: self.detail,
            flow_steps: self.flow_steps,
            fill_pattern: self.fill_pattern.clone(),
            fill_overlap: self.fill_overlap,
            pen_width_mm: base.pen_width_mm,
            regions: Vec::new(),
        }
    }
}

/// Trace an image that has at least one enabled region.
pub fn vectorize_with_regions(rgba: &[u8], w: usize, h: usize, p: &Params) -> Vec<Stroke> {
    let (tw, th) = (p.target_w_mm, p.target_h_mm);
    let full_box = rect_shapes(
        -EDGE_PAD_MM,
        -EDGE_PAD_MM,
        tw + EDGE_PAD_MM,
        th + EDGE_PAD_MM,
    );

    // Convert each enabled region into a normalized polygon in element-local mm, clipped to the
    // padded image box.
    let mut enabled_polys: Vec<(usize, Shapes<[f32; 2]>)> = Vec::new();
    for (idx, reg) in p.regions.iter().enumerate() {
        if !reg.enabled {
            continue;
        }
        let Some(ref shape) = reg.shape else { continue };
        let poly = shape_to_mm(shape, tw, th);
        if poly.is_empty() {
            continue;
        }
        let clipped = poly.overlay(&full_box, OverlayRule::Intersect, FillRule::EvenOdd);
        if !clipped.is_empty() {
            enabled_polys.push((idx, clipped));
        }
    }

    // No valid enabled regions after sanitization → fall back to plain base tracing.
    if enabled_polys.is_empty() {
        if p.method == "none" {
            return vec![];
        }
        let grid = Grid::build(rgba, w, h, tw, th, p.invert);
        return run_method(&grid, p);
    }

    // Reverse sweep to compute mutually disjoint effective domains:
    // - Region i (mode == "method"): P_i \ ⋃_{j > i} P_j
    // - Base image: FullBox \ ⋃_{all i} P_i
    // - Exclude regions produce no strokes and subtract from everything underneath them.
    let mut higher: Shapes<[f32; 2]> = Vec::new();
    let mut method_domains: Vec<(usize, Shapes<[f32; 2]>)> = Vec::new();
    for (idx, poly) in enabled_polys.iter().rev() {
        if p.regions[*idx].mode != "exclude" {
            let domain = if higher.is_empty() {
                poly.clone()
            } else {
                poly.overlay(&higher, OverlayRule::Difference, FillRule::EvenOdd)
            };
            if !domain.is_empty() {
                method_domains.push((*idx, domain));
            }
        }
        higher = if higher.is_empty() {
            poly.clone()
        } else {
            higher.overlay(poly, OverlayRule::Union, FillRule::EvenOdd)
        };
    }
    method_domains.reverse();
    let base_domain = full_box.overlay(&higher, OverlayRule::Difference, FillRule::EvenOdd);

    // Decode raw darkness once; each layer builds its own inverted+masked grid from it.
    let raw_dark = Grid::raw_darkness(rgba, w, h);

    let mut out: Vec<Stroke> = Vec::new();
    if p.method != "none" && !base_domain.is_empty() {
        let rings = shapes_to_rings(&base_domain);
        let grid = Grid::from_darkness_masked(&raw_dark, w, h, tw, th, p.invert, &rings);
        let strokes = run_method(&grid, p);
        out.extend(clip_to_polygon(&strokes, &rings));
    }

    for (idx, domain) in method_domains {
        let reg = &p.regions[idx];
        if reg.method == "none" {
            continue;
        }
        let rp = reg.to_params(p);
        let rings = shapes_to_rings(&domain);
        let grid = Grid::from_darkness_masked(&raw_dark, w, h, tw, th, rp.invert, &rings);
        let strokes = run_method(&grid, &rp);
        out.extend(clip_to_polygon(&strokes, &rings));
    }

    out
}

fn rect_shapes(x0: f32, y0: f32, x1: f32, y1: f32) -> Shapes<[f32; 2]> {
    if x1 <= x0 || y1 <= y0 {
        return Vec::new();
    }
    let contour = vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    let empty: Vec<Vec<[f32; 2]>> = Vec::new();
    vec![contour].overlay(&empty, OverlayRule::Subject, FillRule::EvenOdd)
}

/// Extend an edge coordinate that sits flush on 0 or 1 outward by `EDGE_PAD_MM` so strokes right
/// on the image perimeter are cleanly included or excluded.
fn edge_mm(norm: f32, span: f32) -> f32 {
    if norm <= 1e-3 {
        -EDGE_PAD_MM
    } else if norm >= 1.0 - 1e-3 {
        span + EDGE_PAD_MM
    } else {
        norm * span
    }
}

fn shape_to_mm(shape: &RegionShape, tw: f32, th: f32) -> Shapes<[f32; 2]> {
    let empty: Vec<Vec<[f32; 2]>> = Vec::new();
    match shape {
        RegionShape::Rect { x, y, w, h } => {
            if !(*w > 1e-5 && *h > 1e-5 && x.is_finite() && y.is_finite()) {
                return Vec::new();
            }
            let x0 = edge_mm(*x, tw);
            let y0 = edge_mm(*y, th);
            let x1 = edge_mm(x + w, tw);
            let y1 = edge_mm(y + h, th);
            rect_shapes(x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1))
        }
        RegionShape::Ellipse { cx, cy, rx, ry } => {
            if !(*rx > 1e-5 && *ry > 1e-5 && cx.is_finite() && cy.is_finite()) {
                return Vec::new();
            }
            let (cxm, cym, rxm, rym) = (cx * tw, cy * th, rx * tw, ry * th);
            let contour: Vec<[f32; 2]> = (0..ELLIPSE_SEGS)
                .map(|i| {
                    let a = i as f32 / ELLIPSE_SEGS as f32 * std::f32::consts::TAU;
                    [cxm + rxm * a.cos(), cym + rym * a.sin()]
                })
                .collect();
            vec![contour].overlay(&empty, OverlayRule::Subject, FillRule::EvenOdd)
        }
        RegionShape::Polygon { points } => {
            if points.len() < 3 {
                return Vec::new();
            }
            let contour: Vec<[f32; 2]> = points
                .iter()
                .filter(|p| p.x.is_finite() && p.y.is_finite())
                .map(|p| [edge_mm(p.x, tw), edge_mm(p.y, th)])
                .collect();
            if contour.len() < 3 {
                return Vec::new();
            }
            vec![contour].overlay(&empty, OverlayRule::Subject, FillRule::EvenOdd)
        }
    }
}

fn shapes_to_rings(shapes: &Shapes<[f32; 2]>) -> Vec<Vec<P>> {
    shapes
        .iter()
        .flat_map(|sh| {
            sh.iter()
                .filter(|c| c.len() >= 3)
                .map(|c| c.iter().map(|&[x, y]| (x, y)).collect::<Vec<P>>())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::vectorize;

    fn solid_black(w: usize, h: usize) -> Vec<u8> {
        let mut rgba = vec![0u8; w * h * 4];
        for i in 0..w * h {
            rgba[i * 4 + 3] = 255;
        }
        rgba
    }

    #[test]
    fn exclude_rect_removes_all_strokes_in_area() {
        let rgba = solid_black(40, 40);
        // Scanlines normally draw across the entire 40×40 box; excluding the center [10,30]×[10,30]
        // must leave ZERO stroke points inside (10.2, 29.8)×(10.2, 29.8).
        let json = r#"{
            "method": "scanlines",
            "targetWidthMm": 40,
            "targetHeightMm": 40,
            "spacing": 2.0,
            "amplitude": 0.5,
            "regions": [{
                "mode": "exclude",
                "enabled": true,
                "shape": { "kind": "rect", "x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5 }
            }]
        }"#;
        let out = vectorize(&rgba, 40, 40, json);
        assert!(!out.is_empty(), "strokes outside excluded area survive");
        for s in &out {
            for p in &s.points {
                assert!(
                    !(p.x > 10.2 && p.x < 29.8 && p.y > 10.2 && p.y < 29.8),
                    "stroke point ({}, {}) leaked into excluded rect",
                    p.x,
                    p.y
                );
            }
        }
    }

    #[test]
    fn method_region_replaces_base_method_in_selected_area() {
        let rgba = solid_black(40, 40);
        // Base is horizontal hatch (0°), right half uses vertical hatch (90°).
        let json = r#"{
            "method": "hatch",
            "targetWidthMm": 40,
            "targetHeightMm": 40,
            "spacing": 2.0,
            "angle": 0,
            "levels": 1,
            "regions": [{
                "mode": "method",
                "enabled": true,
                "shape": { "kind": "rect", "x": 0.5, "y": 0.0, "w": 0.5, "h": 1.0 },
                "method": "hatch",
                "spacing": 2.0,
                "angle": 90,
                "levels": 1
            }]
        }"#;
        let out = vectorize(&rgba, 40, 40, json);
        assert!(!out.is_empty());
        let (mut horiz_left, mut vert_right) = (0usize, 0usize);
        for s in &out {
            let a = s.points[0];
            let b = *s.points.last().unwrap();
            let mid_x = (a.x + b.x) * 0.5;
            let dx = (b.x - a.x).abs();
            let dy = (b.y - a.y).abs();
            if mid_x < 19.5 {
                assert!(dy < 0.2, "left half should stay horizontal (dy={dy})");
                horiz_left += 1;
            } else if mid_x > 20.5 {
                assert!(dx < 0.2, "right half should be vertical (dx={dx})");
                vert_right += 1;
            }
        }
        assert!(horiz_left > 5 && vert_right > 5);
    }

    #[test]
    fn later_exclude_carves_out_of_earlier_method_region() {
        let rgba = solid_black(40, 40);
        // Region 0 applies outlinefill to the whole box; Region 1 excludes a central ellipse.
        let json = r#"{
            "method": "contours",
            "targetWidthMm": 40,
            "targetHeightMm": 40,
            "penWidthMm": 1.0,
            "regions": [
                {
                    "mode": "method",
                    "enabled": true,
                    "shape": { "kind": "rect", "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0 },
                    "method": "outlinefill",
                    "fillPattern": "lines",
                    "fillOverlap": 0.1,
                    "angle": 0,
                    "threshold": 128,
                    "simplifyTol": 0.2,
                    "minArea": 2
                },
                {
                    "mode": "exclude",
                    "enabled": true,
                    "shape": { "kind": "ellipse", "cx": 0.5, "cy": 0.5, "rx": 0.25, "ry": 0.25 }
                }
            ]
        }"#;
        let out = vectorize(&rgba, 40, 40, json);
        assert!(!out.is_empty());
        for s in &out {
            for p in &s.points {
                let d = (p.x - 20.0).hypot(p.y - 20.0);
                assert!(
                    d >= 9.5,
                    "point ({}, {}) fell inside excluded circle (r={d})",
                    p.x,
                    p.y
                );
            }
        }
    }

    #[test]
    fn polygon_region_and_disabled_region_work() {
        let rgba = solid_black(40, 40);
        // Disabled exclude region should have zero effect; enabled polygon exclude carves triangle.
        let json = r#"{
            "method": "scanlines",
            "targetWidthMm": 40,
            "targetHeightMm": 40,
            "spacing": 2.0,
            "amplitude": 0.0,
            "regions": [
                {
                    "mode": "exclude",
                    "enabled": false,
                    "shape": { "kind": "rect", "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0 }
                },
                {
                    "mode": "exclude",
                    "enabled": true,
                    "shape": {
                        "kind": "polygon",
                        "points": [
                            { "x": 0.2, "y": 0.2 },
                            { "x": 0.8, "y": 0.2 },
                            { "x": 0.5, "y": 0.8 }
                        ]
                    }
                }
            ]
        }"#;
        let out = vectorize(&rgba, 40, 40, json);
        assert!(!out.is_empty());
        // Center of the excluded triangle (20, 16) must have no stroke points nearby.
        for s in &out {
            for p in &s.points {
                assert!(
                    (p.x - 20.0).hypot(p.y - 16.0) > 2.0,
                    "point ({}, {}) inside excluded triangle",
                    p.x,
                    p.y
                );
            }
        }
    }

    #[test]
    fn base_none_traces_only_inside_method_region() {
        let rgba = solid_black(40, 40);
        let json = r#"{
            "method": "none",
            "targetWidthMm": 40,
            "targetHeightMm": 40,
            "regions": [{
                "mode": "method",
                "enabled": true,
                "shape": { "kind": "rect", "x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5 },
                "method": "scanlines",
                "spacing": 2.0,
                "amplitude": 0.0
            }]
        }"#;
        let out = vectorize(&rgba, 40, 40, json);
        assert!(!out.is_empty());
        for s in &out {
            for p in &s.points {
                assert!(
                    p.x >= 9.9 && p.x <= 30.1 && p.y >= 9.9 && p.y <= 30.1,
                    "point ({}, {}) outside method region when base is none",
                    p.x,
                    p.y
                );
            }
        }
    }
}
