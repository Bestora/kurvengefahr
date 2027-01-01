//! SVG import → native multi-contour geometry. Parsing, transform resolution and curve flattening
//! are done by usvg (no text/font features — text nodes are skipped); occlusion is real polygon
//! boolean (i_overlay), subtracting upper filled shapes from those beneath so only the visible part
//! of each becomes geometry. The result crosses the WASM boundary as CSR rings grouped per output
//! shape, with each shape's source colour + fill darkness, so the TS side builds `path` elements
//! (nearest-palette pen, hatch density from darkness). A pen plotter has no solid fill, so a filled
//! region imports as a closed shape (the app hatches it); a stroked path imports as its centreline.

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::float::single::SingleFloatOverlay;
use usvg::tiny_skia_path::PathSegment;
use wasm_bindgen::prelude::*;

use crate::clip::{clip as clip_strokes_rect, clip_to_polygon, Rect};
use crate::geom::{Point, Stroke};

type P = [f32; 2];
type Ring = Vec<P>;
type Contours = Vec<Ring>;

/// Flatten tolerance in mm (post-scale): max chord deviation when flattening Béziers.
const TOL: f32 = crate::tess::SVG_FLATTEN_TOL;

#[derive(serde::Deserialize)]
#[serde(default)]
struct Params {
    /// Subtract upper filled shapes from those beneath (paint order) so hidden areas don't plot.
    occlude: bool,
    /// Longest side, in mm, to scale the SVG into. `<= 0` keeps the SVG's user units as mm.
    target_size: f32,
    /// Millimetres per usvg px, for 1:1 import. usvg resolves physical units to px at 96 dpi, so the
    /// caller passes 25.4/96 for physical SVGs or 25.4/dpi for pixel ones. `> 0` overrides
    /// `target_size`.
    px_to_mm: f32,
}
impl Default for Params {
    fn default() -> Self {
        Self {
            occlude: true,
            target_size: 200.0,
            px_to_mm: 0.0,
        }
    }
}

/// A flattened source shape (one usvg `Path`), in mm, with its paint (already clipped to any
/// enclosing `<clipPath>` and the root `<svg>` viewport).
struct Shape {
    /// Clipped fill polygons (present only when the path has a fill).
    fill_rings: Contours,
    /// Clipped stroke subpaths (present only when the path has a stroke).
    stroke_subpaths: Vec<(Ring, bool)>,
    /// (packed 0xRRGGBB, darkness 0..1) when the path has a fill.
    fill: Option<(u32, f32)>,
    /// Packed 0xRRGGBB when the path has a stroke.
    stroke: Option<u32>,
}

fn mid(a: P, b: P) -> P {
    [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]
}

fn dist_pt_line(p: P, a: P, b: P) -> f32 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let len = (dx * dx + dy * dy).sqrt();
    if len < 1e-9 {
        return ((p[0] - a[0]).powi(2) + (p[1] - a[1]).powi(2)).sqrt();
    }
    ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx).abs() / len
}

fn flatten_cubic(p0: P, p1: P, p2: P, p3: P, depth: u8, out: &mut Ring) {
    if depth >= 18 || (dist_pt_line(p1, p0, p3) <= TOL && dist_pt_line(p2, p0, p3) <= TOL) {
        out.push(p3);
        return;
    }
    let p01 = mid(p0, p1);
    let p12 = mid(p1, p2);
    let p23 = mid(p2, p3);
    let p012 = mid(p01, p12);
    let p123 = mid(p12, p23);
    let p0123 = mid(p012, p123);
    flatten_cubic(p0, p01, p012, p0123, depth + 1, out);
    flatten_cubic(p0123, p123, p23, p3, depth + 1, out);
}

fn flatten_quad(p0: P, p1: P, p2: P, depth: u8, out: &mut Ring) {
    if depth >= 18 || dist_pt_line(p1, p0, p2) <= TOL {
        out.push(p2);
        return;
    }
    let p01 = mid(p0, p1);
    let p12 = mid(p1, p2);
    let p012 = mid(p01, p12);
    flatten_quad(p0, p01, p012, depth + 1, out);
    flatten_quad(p012, p12, p2, depth + 1, out);
}

/// Flatten one usvg path to mm-space subpaths, applying `t` then `scale`.
fn flatten_with_transform(path: &usvg::Path, t: usvg::Transform, scale: f32) -> Vec<(Ring, bool)> {
    let map = |p: usvg::tiny_skia_path::Point| -> P {
        [
            (p.x * t.sx + p.y * t.kx + t.tx) * scale,
            (p.x * t.ky + p.y * t.sy + t.ty) * scale,
        ]
    };
    let mut out: Vec<(Ring, bool)> = Vec::new();
    let mut cur: Ring = Vec::new();
    let mut last: P = [0.0, 0.0];
    let flush = |cur: &mut Ring, out: &mut Vec<(Ring, bool)>, closed: bool| {
        if cur.len() >= 2 {
            out.push((std::mem::take(cur), closed));
        } else {
            cur.clear();
        }
    };
    for seg in path.data().segments() {
        match seg {
            PathSegment::MoveTo(p) => {
                flush(&mut cur, &mut out, false);
                last = map(p);
                cur.push(last);
            }
            PathSegment::LineTo(p) => {
                last = map(p);
                cur.push(last);
            }
            PathSegment::QuadTo(p1, p) => {
                let (c1, e) = (map(p1), map(p));
                flatten_quad(last, c1, e, 0, &mut cur);
                last = e;
            }
            PathSegment::CubicTo(p1, p2, p) => {
                let (c1, c2, e) = (map(p1), map(p2), map(p));
                flatten_cubic(last, c1, c2, e, 0, &mut cur);
                last = e;
            }
            PathSegment::Close => flush(&mut cur, &mut out, true),
        }
    }
    flush(&mut cur, &mut out, false);
    out
}

/// Flatten one usvg path to mm-space subpaths, applying its absolute transform then `scale`.
fn flatten(path: &usvg::Path, scale: f32) -> Vec<(Ring, bool)> {
    flatten_with_transform(path, path.abs_transform(), scale)
}

fn paint_rgb(paint: &usvg::Paint) -> u32 {
    match paint {
        usvg::Paint::Color(c) => ((c.red as u32) << 16) | ((c.green as u32) << 8) | c.blue as u32,
        _ => 0x808080, // gradient / pattern: no gradients on a plotter — treat as mid grey
    }
}

/// Perceptual darkness 0..1 (1 = black), scaled by paint opacity (more transparent ⇒ lighter).
fn darkness(rgb: u32, opacity: f32) -> f32 {
    let r = ((rgb >> 16) & 0xff) as f32;
    let g = ((rgb >> 8) & 0xff) as f32;
    let b = (rgb & 0xff) as f32;
    let lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
    ((1.0 - lum) * opacity).clamp(0.0, 1.0)
}

/// Active clipping context while descending the usvg tree.
/// `root_rect` is the root `<svg>` viewport in mm (exact inclusive Liang–Barsky for strokes;
/// rectangle polygon for fills). `poly` holds any intersected `<clipPath>` / nested `<svg>` region.
#[derive(Clone)]
struct ClipState {
    root_rect: Option<Rect>,
    poly: Option<Contours>,
}

fn rect_contour(x0: f32, y0: f32, x1: f32, y1: f32) -> Contours {
    vec![vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
}

fn boolean_rule(subj: &Contours, clip: &Contours, rule: OverlayRule, fill: FillRule) -> Contours {
    subj.overlay(clip, rule, fill)
        .into_iter()
        .flatten()
        .collect()
}

fn boolean(subj: &Contours, clip: &Contours, rule: OverlayRule) -> Contours {
    boolean_rule(subj, clip, rule, FillRule::NonZero)
}

fn collect_clip_group(
    group: &usvg::Group,
    base_ts: usvg::Transform,
    scale: f32,
    out: &mut Contours,
) {
    for node in group.children() {
        match node {
            usvg::Node::Group(g) => {
                let mut sub = Vec::new();
                collect_clip_group(g, base_ts, scale, &mut sub);
                if let Some(cp) = g.clip_path() {
                    let mask = extract_clip_path(cp, base_ts.pre_concat(g.abs_transform()), scale);
                    sub = if mask.is_empty() {
                        Vec::new()
                    } else {
                        boolean(&sub, &mask, OverlayRule::Intersect)
                    };
                }
                if !sub.is_empty() {
                    *out = if out.is_empty() {
                        sub
                    } else {
                        boolean(out, &sub, OverlayRule::Union)
                    };
                }
            }
            usvg::Node::Path(p) => {
                if !p.is_visible() {
                    continue;
                }
                let ts = base_ts.pre_concat(p.abs_transform());
                let rings: Contours = flatten_with_transform(p, ts, scale)
                    .into_iter()
                    .filter(|(r, _)| r.len() >= 3)
                    .map(|(r, _)| r)
                    .collect();
                if rings.is_empty() {
                    continue;
                }
                let fill_rule = match p.fill().map(|f| f.rule()) {
                    Some(usvg::FillRule::EvenOdd) => FillRule::EvenOdd,
                    _ => FillRule::NonZero,
                };
                let empty: Contours = Vec::new();
                let norm = boolean_rule(&rings, &empty, OverlayRule::Subject, fill_rule);
                if !norm.is_empty() {
                    *out = if out.is_empty() {
                        norm
                    } else {
                        boolean(out, &norm, OverlayRule::Union)
                    };
                }
            }
            _ => {}
        }
    }
}

fn extract_clip_path(clip: &usvg::ClipPath, group_abs: usvg::Transform, scale: f32) -> Contours {
    let base_ts = group_abs.pre_concat(clip.transform());
    let mut region = Vec::new();
    collect_clip_group(clip.root(), base_ts, scale, &mut region);
    if region.is_empty() {
        return region;
    }
    if let Some(parent_clip) = clip.clip_path() {
        let parent_region = extract_clip_path(parent_clip, group_abs, scale);
        if parent_region.is_empty() {
            return Vec::new();
        }
        region = boolean(&region, &parent_region, OverlayRule::Intersect);
    }
    region
}

fn clip_fills(rings: Contours, fill_rule: FillRule, clip: &ClipState) -> Contours {
    if rings.is_empty() {
        return rings;
    }
    // Normalize even-odd fills first so subsequent NonZero clipping/occlusion sees true area.
    let mut cur = if matches!(fill_rule, FillRule::EvenOdd) {
        let empty: Contours = Vec::new();
        boolean_rule(&rings, &empty, OverlayRule::Subject, FillRule::EvenOdd)
    } else {
        rings
    };
    if let Some(ref r) = clip.root_rect {
        if cur.is_empty() {
            return cur;
        }
        let rect_poly = rect_contour(r.x0, r.y0, r.x1, r.y1);
        cur = boolean(&cur, &rect_poly, OverlayRule::Intersect);
    }
    if let Some(ref poly) = clip.poly {
        if cur.is_empty() {
            return cur;
        }
        cur = boolean(&cur, poly, OverlayRule::Intersect);
    }
    cur
}

fn ring_to_stroke(ring: &Ring, closed: bool) -> Stroke {
    let mut points: Vec<Point> = ring
        .iter()
        .map(|&[x, y]| Point {
            x,
            y,
            pressure: 1.0,
        })
        .collect();
    if closed && points.len() >= 2 {
        let first = points[0];
        let last = *points.last().unwrap();
        if (first.x - last.x).hypot(first.y - last.y) > 1e-4 {
            points.push(first);
        }
    }
    Stroke {
        points,
        pen: 0,
        reversible: true,
        group: 0,
        part: 0,
        passes: 1,
    }
}

fn stroke_to_subpath(s: Stroke, was_closed: bool, orig_len: usize) -> Option<(Ring, bool)> {
    if s.points.len() < 2 {
        return None;
    }
    let mut ring: Ring = s.points.into_iter().map(|p| [p.x, p.y]).collect();
    let mut closed = false;
    if was_closed && ring.len() >= 3 {
        let first = ring[0];
        let last = *ring.last().unwrap();
        if (first[0] - last[0]).hypot(first[1] - last[1]) < 1e-3 && ring.len() >= orig_len {
            ring.pop();
            closed = true;
        }
    }
    if ring.len() >= 2 {
        Some((ring, closed))
    } else {
        None
    }
}

fn clip_strokes(subpaths: &[(Ring, bool)], clip: &ClipState) -> Vec<(Ring, bool)> {
    if clip.root_rect.is_none() && clip.poly.is_none() {
        return subpaths.to_vec();
    }
    // Small inclusive outward pad (0.005 mm) on the root viewport rect so exact-flush border
    // strokes (e.g. `<rect x="0" y="0" width="100" height="50" stroke="black"/>`) are kept despite
    // floating-point round-trip noise.
    const EPS: f32 = 5e-3;
    let padded_rect = clip.root_rect.as_ref().map(|r| Rect {
        x0: r.x0 - EPS,
        y0: r.y0 - EPS,
        x1: r.x1 + EPS,
        y1: r.y1 + EPS,
    });
    let poly_rings: Option<Vec<Vec<(f32, f32)>>> = clip.poly.as_ref().map(|contours| {
        contours
            .iter()
            .filter(|r| r.len() >= 3)
            .map(|r| r.iter().map(|&[x, y]| (x, y)).collect())
            .collect()
    });

    let mut out = Vec::new();
    for (ring, closed) in subpaths {
        let mut pieces = vec![ring_to_stroke(ring, *closed)];
        if let Some(ref r) = padded_rect {
            pieces = clip_strokes_rect(&pieces, r);
        }
        if let Some(ref rings) = poly_rings {
            if !pieces.is_empty() {
                pieces = clip_to_polygon(&pieces, rings);
            }
        }
        let multi = pieces.len() > 1;
        for piece in pieces {
            if let Some(sub) = stroke_to_subpath(piece, *closed && !multi, ring.len()) {
                out.push(sub);
            }
        }
    }
    out
}

fn collect(group: &usvg::Group, scale: f32, clip: &ClipState, shapes: &mut Vec<Shape>) {
    for node in group.children() {
        match node {
            usvg::Node::Group(g) => {
                let child_clip = if let Some(cp) = g.clip_path() {
                    let cp_region = extract_clip_path(cp, g.abs_transform(), scale);
                    if cp_region.is_empty() {
                        continue; // fully clipped out
                    }
                    let merged = match &clip.poly {
                        Some(prev) => boolean(prev, &cp_region, OverlayRule::Intersect),
                        None => cp_region,
                    };
                    if merged.is_empty() {
                        continue;
                    }
                    ClipState {
                        root_rect: clip.root_rect.as_ref().map(|r| Rect {
                            x0: r.x0,
                            y0: r.y0,
                            x1: r.x1,
                            y1: r.y1,
                        }),
                        poly: Some(merged),
                    }
                } else {
                    clip.clone()
                };
                collect(g, scale, &child_clip, shapes);
            }
            usvg::Node::Path(p) => {
                if !p.is_visible() {
                    continue;
                }
                let subpaths = flatten(p, scale);
                if subpaths.is_empty() {
                    continue;
                }
                let fill = p.fill().map(|f| {
                    let rgb = paint_rgb(f.paint());
                    (rgb, darkness(rgb, f.opacity().get()))
                });
                let stroke = p.stroke().map(|s| paint_rgb(s.paint()));
                let fill_rings = if let Some(f) = p.fill() {
                    let raw: Contours = subpaths
                        .iter()
                        .filter(|(r, _)| r.len() >= 3)
                        .map(|(r, _)| r.clone())
                        .collect();
                    let rule = match f.rule() {
                        usvg::FillRule::EvenOdd => FillRule::EvenOdd,
                        usvg::FillRule::NonZero => FillRule::NonZero,
                    };
                    clip_fills(raw, rule, clip)
                } else {
                    Vec::new()
                };
                let stroke_subpaths = if stroke.is_some() {
                    clip_strokes(&subpaths, clip)
                } else {
                    Vec::new()
                };
                let has_fill = !fill_rings.is_empty();
                let has_stroke = !stroke_subpaths.is_empty();
                if !has_fill && !has_stroke {
                    continue;
                }
                shapes.push(Shape {
                    fill_rings,
                    stroke_subpaths,
                    fill: if has_fill { fill } else { None },
                    stroke: if has_stroke { stroke } else { None },
                });
            }
            _ => {} // Image / Text (no text feature) are ignored
        }
    }
}

/// Root `<svg>` metadata extracted before usvg parses, plus optional normalized XML bytes when
/// exactly one of `width`/`height` was omitted alongside a `viewBox` (fixing usvg's aspect-ratio
/// fallback).
struct RootSvgMeta {
    has_viewport: bool,
    is_physical: bool,
    overflow_visible: bool,
    /// When the root `<svg>` has an explicit non-% width (resp. height) but NO `viewBox` and NO
    /// counterpart dimension, usvg's `restore_viewbox` overwrites `tree.size` with the tight bbox.
    /// Remembering the explicit px dimension lets us preserve it.
    explicit_width_px: Option<f32>,
    explicit_height_px: Option<f32>,
}

fn parse_length_attr(raw: &str) -> Option<(f32, String)> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // Split leading floating-point literal (incl. sign, decimal, exponent) from trailing unit.
    let bytes = s.as_bytes();
    let mut i = 0;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let mut saw_digit = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        saw_digit = true;
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            saw_digit = true;
            i += 1;
        }
    }
    if !saw_digit {
        return None;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        let exp_start = i;
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let mut exp_digits = false;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            exp_digits = true;
            i += 1;
        }
        if !exp_digits {
            i = exp_start;
        }
    }
    let val: f32 = s[..i].parse().ok()?;
    if !val.is_finite() || val <= 0.0 {
        return None;
    }
    let unit = s[i..].trim().to_ascii_lowercase();
    Some((val, unit))
}

fn is_physical_unit(unit: &str) -> bool {
    matches!(unit, "mm" | "cm" | "in" | "pt" | "pc")
}

fn length_to_px_96(val: f32, unit: &str) -> Option<f32> {
    let factor = match unit {
        "" | "px" => 1.0,
        "in" => 96.0,
        "cm" => 96.0 / 2.54,
        "mm" => 96.0 / 25.4,
        "pt" => 96.0 / 72.0,
        "pc" => 96.0 / 6.0,
        _ => return None,
    };
    Some(val * factor)
}

fn parse_viewbox_attr(raw: &str) -> Option<(f32, f32, f32, f32)> {
    let nums: Vec<f32> = raw
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .collect();
    if nums.len() == 4 && nums.iter().all(|v| v.is_finite()) && nums[2] > 0.0 && nums[3] > 0.0 {
        Some((nums[0], nums[1], nums[2], nums[3]))
    } else {
        None
    }
}

fn style_prop<'a>(style: &'a str, prop: &str) -> Option<&'a str> {
    let mut found = None;
    for decl in style.split(';') {
        if let Some((k, v)) = decl.split_once(':') {
            if k.trim().eq_ignore_ascii_case(prop) {
                found = Some(v.trim());
            }
        }
    }
    found
}

/// Find the byte index of the closing `>` (or `/` of `/>`) of the start tag beginning at `start`.
fn start_tag_insert_pos(xml: &str, start: usize) -> Option<usize> {
    let b = xml.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < b.len() {
        let ch = b[i];
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
        } else if ch == b'"' || ch == b'\'' {
            quote = Some(ch);
        } else if ch == b'>' {
            return Some(if i > start && b[i - 1] == b'/' {
                i - 1
            } else {
                i
            });
        }
        i += 1;
    }
    None
}

fn patch_root_attr(
    xml: &str,
    root: usvg::roxmltree::Node<'_, '_>,
    attr_name: &str,
    value: &str,
) -> Option<String> {
    if let Some(attr) = root.attribute_node(attr_name) {
        let r = attr.range();
        let mut out = String::with_capacity(xml.len() + value.len() + attr_name.len() + 4);
        out.push_str(&xml[..r.start]);
        out.push_str(attr_name);
        out.push_str("=\"");
        out.push_str(value);
        out.push('"');
        out.push_str(&xml[r.end..]);
        return Some(out);
    }
    let pos = start_tag_insert_pos(xml, root.range().start)?;
    let mut out = String::with_capacity(xml.len() + value.len() + attr_name.len() + 5);
    out.push_str(&xml[..pos]);
    out.push(' ');
    out.push_str(attr_name);
    out.push_str("=\"");
    out.push_str(value);
    out.push('"');
    out.push_str(&xml[pos..]);
    Some(out)
}

fn inspect_and_normalize_svg(bytes: &[u8]) -> (Option<Vec<u8>>, RootSvgMeta) {
    let default_meta = RootSvgMeta {
        has_viewport: false,
        is_physical: false,
        overflow_visible: false,
        explicit_width_px: None,
        explicit_height_px: None,
    };
    let Ok(xml) = std::str::from_utf8(bytes) else {
        return (None, default_meta);
    };
    let Ok(doc) = usvg::roxmltree::Document::parse(xml) else {
        return (None, default_meta);
    };
    let root = doc.root_element();
    if !root.tag_name().name().eq_ignore_ascii_case("svg") {
        return (None, default_meta);
    }

    let style = root.attribute("style").unwrap_or("");
    let attr_w = root.attribute("width");
    let attr_h = root.attribute("height");
    let raw_w = attr_w.or_else(|| style_prop(style, "width"));
    let raw_h = attr_h.or_else(|| style_prop(style, "height"));
    let w_len = raw_w.and_then(parse_length_attr);
    let h_len = raw_h.and_then(parse_length_attr);
    let vb = root.attribute("viewBox").and_then(parse_viewbox_attr);

    let overflow_raw = root
        .attribute("overflow")
        .or_else(|| style_prop(style, "overflow"));
    let overflow_visible = overflow_raw.is_some_and(|v| v.trim().eq_ignore_ascii_case("visible"));

    let has_abs_w = w_len.as_ref().is_some_and(|(_, u)| u != "%");
    let has_abs_h = h_len.as_ref().is_some_and(|(_, u)| u != "%");
    let is_physical = w_len.as_ref().is_some_and(|(_, u)| is_physical_unit(u))
        || h_len.as_ref().is_some_and(|(_, u)| is_physical_unit(u));
    let has_viewport = has_abs_w || has_abs_h || vb.is_some();

    let mut patch_w: Option<String> = None;
    let mut patch_h: Option<String> = None;
    // Promote CSS `style="width:…; height:…"` onto root attributes so usvg resolves them too.
    if attr_w.is_none() && has_abs_w {
        if let Some(rw) = raw_w {
            patch_w = Some(rw.trim().to_string());
        }
    }
    if attr_h.is_none() && has_abs_h {
        if let Some(rh) = raw_h {
            patch_h = Some(rh.trim().to_string());
        }
    }

    let mut explicit_width_px = None;
    let mut explicit_height_px = None;

    if let Some((_, _, vb_w, vb_h)) = vb {
        // When only one of width/height is given alongside a viewBox, derive the missing dimension
        // from the viewBox aspect ratio (matching browser/SVG spec rather than usvg's 100%-of-vb px).
        if has_abs_w && !has_abs_h {
            if let Some((wv, ref wu)) = w_len {
                let hv = wv * (vb_h / vb_w);
                patch_h = Some(format!("{hv}{wu}"));
            }
        } else if has_abs_h && !has_abs_w {
            if let Some((hv, ref hu)) = h_len {
                let wv = hv * (vb_w / vb_h);
                patch_w = Some(format!("{wv}{hu}"));
            }
        }
    } else if has_abs_w && !has_abs_h {
        if let Some((wv, ref wu)) = w_len {
            explicit_width_px = length_to_px_96(wv, wu);
        }
    } else if has_abs_h && !has_abs_w {
        if let Some((hv, ref hu)) = h_len {
            explicit_height_px = length_to_px_96(hv, hu);
        }
    }

    let mut patched: Option<String> = None;
    if let Some(ref wv) = patch_w {
        patched = patch_root_attr(xml, root, "width", wv);
    }
    if let Some(ref hv) = patch_h {
        let cur = patched.as_deref().unwrap_or(xml);
        if let Ok(d2) = usvg::roxmltree::Document::parse(cur) {
            if let Some(next) = patch_root_attr(cur, d2.root_element(), "height", hv) {
                patched = Some(next);
            }
        }
    }

    (
        patched.map(String::into_bytes),
        RootSvgMeta {
            has_viewport,
            is_physical,
            overflow_visible,
            explicit_width_px,
            explicit_height_px,
        },
    )
}

/// CSR output: rings grouped per output shape, each shape carrying its source colour/darkness/kind.
struct Out {
    xy: Vec<f32>,
    ring_starts: Vec<u32>,
    ring_closed: Vec<u8>,
    shape_starts: Vec<u32>,
    colors: Vec<u32>,
    darkness: Vec<f32>,
    kind: Vec<u8>, // 0 = filled region, 1 = stroke centreline
    viewport_w: f32,
    viewport_h: f32,
    is_physical: bool,
    has_viewport: bool,
}
impl Out {
    fn new() -> Self {
        Self {
            xy: Vec::new(),
            ring_starts: vec![0],
            ring_closed: Vec::new(),
            shape_starts: vec![0],
            colors: Vec::new(),
            darkness: Vec::new(),
            kind: Vec::new(),
            viewport_w: 0.0,
            viewport_h: 0.0,
            is_physical: false,
            has_viewport: false,
        }
    }
    fn ring(&mut self, r: &Ring, closed: bool) {
        if r.len() < 2 {
            return;
        }
        for p in r {
            self.xy.push(p[0]);
            self.xy.push(p[1]);
        }
        self.ring_starts.push((self.xy.len() / 2) as u32);
        self.ring_closed.push(closed as u8);
    }
    /// Close out a shape if it added any rings since the last one.
    fn shape(&mut self, rgb: u32, dark: f32, kind: u8) {
        let rings = (self.ring_starts.len() - 1) as u32;
        if *self.shape_starts.last().unwrap() == rings {
            return; // no rings added — skip empty shape
        }
        self.shape_starts.push(rings);
        self.colors.push(rgb);
        self.darkness.push(dark);
        self.kind.push(kind);
    }
}

/// Parse + flatten + clip + (optionally) occlude an SVG, producing per-shape multi-contour geometry.
pub fn import(bytes: &[u8], params_json: &str) -> SvgImport {
    let params: Params = serde_json::from_str(params_json).unwrap_or_default();
    let (normalized, meta) = inspect_and_normalize_svg(bytes);
    let data = normalized.as_deref().unwrap_or(bytes);
    let tree = match usvg::Tree::from_data(data, &usvg::Options::default()) {
        Ok(t) => t,
        Err(_) => return SvgImport { inner: Out::new() },
    };
    let size = tree.size();
    let vp_w_px = meta.explicit_width_px.unwrap_or_else(|| size.width());
    let vp_h_px = meta.explicit_height_px.unwrap_or_else(|| size.height());
    let scale = if params.px_to_mm > 0.0 {
        params.px_to_mm // 1:1 import (real-world size)
    } else if params.target_size > 0.0 {
        params.target_size / vp_w_px.max(vp_h_px).max(1e-3)
    } else {
        1.0
    };
    let viewport_w = vp_w_px * scale;
    let viewport_h = vp_h_px * scale;

    let root_clip = ClipState {
        root_rect: if meta.has_viewport && !meta.overflow_visible {
            Some(Rect {
                x0: 0.0,
                y0: 0.0,
                x1: viewport_w,
                y1: viewport_h,
            })
        } else {
            None
        },
        poly: None,
    };

    let mut shapes: Vec<Shape> = Vec::new();
    collect(tree.root(), scale, &root_clip, &mut shapes);

    // Each filled shape's fill rings (already clipped), and the visible part after occlusion.
    let fills: Vec<Contours> = shapes
        .iter()
        .map(|s| match s.fill {
            Some(_) => s.fill_rings.clone(),
            None => Vec::new(),
        })
        .collect();
    let mut visible = fills.clone();
    if params.occlude {
        // Walk top → bottom, subtracting everything painted above from each shape.
        let mut covered: Contours = Vec::new();
        for i in (0..shapes.len()).rev() {
            if fills[i].is_empty() {
                continue;
            }
            visible[i] = if covered.is_empty() {
                fills[i].clone()
            } else {
                boolean(&fills[i], &covered, OverlayRule::Difference)
            };
            covered = if covered.is_empty() {
                fills[i].clone()
            } else {
                boolean(&covered, &fills[i], OverlayRule::Union)
            };
        }
    }

    let mut out = Out::new();
    out.viewport_w = viewport_w;
    out.viewport_h = viewport_h;
    out.is_physical = meta.is_physical;
    out.has_viewport = meta.has_viewport;
    for (i, s) in shapes.iter().enumerate() {
        if let Some((rgb, dark)) = s.fill {
            for r in &visible[i] {
                out.ring(r, true);
            }
            out.shape(rgb, dark, 0);
        }
        if let Some(rgb) = s.stroke {
            for (r, closed) in &s.stroke_subpaths {
                out.ring(r, *closed);
            }
            out.shape(rgb, 0.0, 1);
        }
    }
    SvgImport { inner: out }
}

/// WASM handle for an import result. CSR layout: `ring_starts` (point units) slices `xy` into rings;
/// `shape_starts` slices the rings into shapes; `colors`/`darkness`/`kind` are one-per-shape.
#[wasm_bindgen]
pub struct SvgImport {
    inner: Out,
}

#[wasm_bindgen]
impl SvgImport {
    #[wasm_bindgen(getter)]
    pub fn xy(&self) -> Vec<f32> {
        self.inner.xy.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn ring_starts(&self) -> Vec<u32> {
        self.inner.ring_starts.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn ring_closed(&self) -> Vec<u8> {
        self.inner.ring_closed.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn shape_starts(&self) -> Vec<u32> {
        self.inner.shape_starts.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn colors(&self) -> Vec<u32> {
        self.inner.colors.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn darkness(&self) -> Vec<f32> {
        self.inner.darkness.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn kind(&self) -> Vec<u8> {
        self.inner.kind.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn viewport_w(&self) -> f32 {
        self.inner.viewport_w
    }
    #[wasm_bindgen(getter)]
    pub fn viewport_h(&self) -> f32 {
        self.inner.viewport_h
    }
    #[wasm_bindgen(getter)]
    pub fn is_physical(&self) -> bool {
        self.inner.is_physical
    }
    #[wasm_bindgen(getter)]
    pub fn has_viewport(&self) -> bool {
        self.inner.has_viewport
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Two overlapping black-filled squares; the second is painted on top of the first.
    const SVG: &[u8] = br#"<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
        <rect width="60" height="60" fill="black"/>
        <rect x="40" y="40" width="60" height="60" fill="black"/></svg>"#;

    #[test]
    fn imports_two_filled_shapes() {
        let r = import(SVG, "{\"occlude\":false,\"target_size\":100}");
        assert_eq!(r.inner.colors.len(), 2, "two filled rects → two shapes");
        assert!(r.inner.kind.iter().all(|&k| k == 0), "both are fills");
        assert!(
            r.inner.darkness.iter().all(|&d| d > 0.99),
            "black ⇒ darkness ~1"
        );
    }

    #[test]
    fn occlusion_clips_the_lower_shape() {
        let full = import(SVG, "{\"occlude\":false,\"target_size\":100}");
        let occ = import(SVG, "{\"occlude\":true,\"target_size\":100}");
        assert_eq!(
            occ.inner.colors.len(),
            2,
            "both shapes survive (lower just shrinks)"
        );
        // The lower square loses its covered corner → an L with more vertices than the plain rects.
        assert!(
            occ.inner.xy.len() > full.inner.xy.len(),
            "occluded lower shape has more vertices"
        );
    }

    #[test]
    fn stroke_only_path_imports_as_centreline() {
        let svg = br#"<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
            <path d="M10 10 L90 10 L90 90" fill="none" stroke="red"/></svg>"#;
        let r = import(svg, "{\"occlude\":true,\"target_size\":100}");
        assert_eq!(r.inner.kind, vec![1], "stroke, no fill → one stroke shape");
        assert_eq!(r.inner.ring_closed, vec![0], "open centreline");
    }

    fn bounds(r: &SvgImport) -> (f32, f32, f32, f32) {
        let mut x0 = f32::INFINITY;
        let mut y0 = f32::INFINITY;
        let mut x1 = f32::NEG_INFINITY;
        let mut y1 = f32::NEG_INFINITY;
        for c in r.inner.xy.as_chunks::<2>().0 {
            x0 = x0.min(c[0]);
            y0 = y0.min(c[1]);
            x1 = x1.max(c[0]);
            y1 = y1.max(c[1]);
        }
        (x0, y0, x1, y1)
    }

    #[test]
    fn clips_fills_and_strokes_to_viewbox() {
        let svg = br#"<svg width="60mm" height="40mm" viewBox="20 10 60 40" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="100" height="80" fill="black"/>
            <line x1="0" y1="30" x2="100" y2="30" stroke="red"/>
            <rect x="50" y="20" width="50" height="20" fill="none" stroke="blue"/>
        </svg>"#;
        let px_to_mm = 25.4 / 96.0;
        let r = import(
            svg,
            &format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}"),
        );
        assert!(r.inner.is_physical);
        assert!(r.inner.has_viewport);
        assert!((r.inner.viewport_w - 60.0).abs() < 0.05);
        assert!((r.inner.viewport_h - 40.0).abs() < 0.05);
        let (x0, y0, x1, y1) = bounds(&r);
        assert!(x0 >= -0.02 && y0 >= -0.02, "clipped min: ({x0}, {y0})");
        assert!(x1 <= 60.02 && y1 <= 40.02, "clipped max: ({x1}, {y1})");
        // The blue stroked rect extends outside the right edge of the viewBox so its clipped
        // remainder must be open (not closed with a bogus chord along x=60).
        let blue_idx = r.inner.colors.iter().position(|&c| c == 0x0000ff).unwrap();
        let ring_idx = r.inner.shape_starts[blue_idx] as usize;
        assert_eq!(
            r.inner.ring_closed[ring_idx], 0,
            "cut-open stroke stays open"
        );
    }

    #[test]
    fn keeps_flush_border_stroke_closed() {
        let svg = br#"<svg width="100mm" height="50mm" viewBox="0 0 100 50" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="100" height="50" fill="none" stroke="black"/>
        </svg>"#;
        let px_to_mm = 25.4 / 96.0;
        let r = import(
            svg,
            &format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}"),
        );
        assert_eq!(r.inner.colors.len(), 1);
        assert_eq!(
            r.inner.ring_closed,
            vec![1],
            "exact-border rect stays closed"
        );
        let (x0, y0, x1, y1) = bounds(&r);
        assert!(x0.abs() < 0.05 && y0.abs() < 0.05);
        assert!((x1 - 100.0).abs() < 0.05 && (y1 - 50.0).abs() < 0.05);
    }

    #[test]
    fn infers_missing_width_or_height_from_viewbox_aspect_ratio() {
        let px_to_mm = 25.4 / 96.0;
        let params = format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}");

        // Only width="100mm" given alongside viewBox="0 0 200 100" → 100 × 50 mm.
        let w_only =
            br#"<svg width="100mm" viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="200" height="100" fill="black"/>
        </svg>"#;
        let rw = import(w_only, &params);
        assert!(rw.inner.is_physical);
        assert!((rw.inner.viewport_w - 100.0).abs() < 0.05);
        assert!((rw.inner.viewport_h - 50.0).abs() < 0.05);
        let (_, _, x1, y1) = bounds(&rw);
        assert!((x1 - 100.0).abs() < 0.1 && (y1 - 50.0).abs() < 0.1);

        // Only height="50mm" given alongside viewBox="0 0 200 100" → 100 × 50 mm.
        let h_only =
            br#"<svg height="50mm" viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="200" height="100" fill="black"/>
        </svg>"#;
        let rh = import(h_only, &params);
        assert!(rh.inner.is_physical);
        assert!((rh.inner.viewport_w - 100.0).abs() < 0.05);
        assert!((rh.inner.viewport_h - 50.0).abs() < 0.05);
        let (_, _, x1, y1) = bounds(&rh);
        assert!((x1 - 100.0).abs() < 0.1 && (y1 - 50.0).abs() < 0.1);
    }

    #[test]
    fn respects_overflow_visible_and_nested_svg_clip_path() {
        let vis = br#"<svg width="50mm" height="50mm" viewBox="0 0 50 50" overflow="visible" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="80" height="50" fill="black"/>
        </svg>"#;
        let px_to_mm = 25.4 / 96.0;
        let rvis = import(
            vis,
            &format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}"),
        );
        let (_, _, x1, _) = bounds(&rvis);
        assert!(
            (x1 - 80.0).abs() < 0.1,
            "overflow=visible keeps shape past viewport"
        );

        // Nested <svg> establishes its own clipped viewport at x=10, y=10, w=30, h=20.
        let nested = br#"<svg width="100mm" height="100mm" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
            <svg x="10" y="10" width="30" height="20" viewBox="0 0 30 20">
                <rect x="-10" y="-10" width="60" height="60" fill="black"/>
            </svg>
        </svg>"#;
        let rn = import(
            nested,
            &format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}"),
        );
        let (x0, y0, x1, y1) = bounds(&rn);
        assert!(
            (x0 - 10.0).abs() < 0.1 && (y0 - 10.0).abs() < 0.1,
            "nested min: ({x0}, {y0})"
        );
        assert!(
            (x1 - 40.0).abs() < 0.1 && (y1 - 30.0).abs() < 0.1,
            "nested max: ({x1}, {y1})"
        );
    }

    #[test]
    fn respects_preserve_aspect_ratio_slice_and_inline_style_size() {
        let px_to_mm = 25.4 / 96.0;
        let params = format!("{{\"occlude\":false,\"px_to_mm\":{px_to_mm}}}");

        // preserveAspectRatio="xMidYMid slice" scales 100×100 up to fill 100×50mm, overflowing
        // vertically by 25mm on each side — viewport clipping must crop it to 100×50mm.
        let slice = br#"<svg width="100mm" height="50mm" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="100" height="100" fill="black"/>
        </svg>"#;
        let rs = import(slice, &params);
        let (x0, y0, x1, y1) = bounds(&rs);
        assert!(x0 >= -0.05 && y0 >= -0.05);
        assert!((x1 - 100.0).abs() < 0.1 && (y1 - 50.0).abs() < 0.1);

        // Inline CSS style="width: 80mm; height: 40mm" on root <svg>.
        let styled = br#"<svg style="width: 80mm; height: 40mm" viewBox="0 0 160 80" xmlns="http://www.w3.org/2000/svg">
            <rect x="0" y="0" width="160" height="80" fill="black"/>
        </svg>"#;
        let rst = import(styled, &params);
        assert!(rst.inner.is_physical);
        assert!((rst.inner.viewport_w - 80.0).abs() < 0.1);
        assert!((rst.inner.viewport_h - 40.0).abs() < 0.1);
    }
}
