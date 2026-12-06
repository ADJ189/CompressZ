use core::fmt::Write as _;
use core::slice;
use std::collections::HashMap;

#[derive(Copy, Clone)]
struct Pt {
    x: f32,
    y: f32,
}

#[inline]
fn perp_distance(p: Pt, a: Pt, b: Pt) -> f32 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len_sq = dx * dx + dy * dy;
    if len_sq == 0.0 {
        return (p.x - a.x).hypot(p.y - a.y);
    }
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len_sq;
    let proj_x = a.x + t * dx;
    let proj_y = a.y + t * dy;
    (p.x - proj_x).hypot(p.y - proj_y)
}

fn rdp(slice_pts: &[Pt], epsilon: f32, out: &mut Vec<Pt>) {
    if slice_pts.len() <= 2 {
        out.extend_from_slice(slice_pts);
        return;
    }
    let mut max_d = 0.0_f32;
    let mut idx = 0_usize;
    let end = slice_pts.len() - 1;
    let a = slice_pts[0];
    let b = slice_pts[end];
    for (i, &p) in slice_pts.iter().enumerate().take(end).skip(1) {
        let d = perp_distance(p, a, b);
        if d > max_d {
            max_d = d;
            idx = i;
        }
    }
    if max_d > epsilon {
        let mut left = Vec::new();
        let mut right = Vec::new();
        rdp(&slice_pts[..=idx], epsilon, &mut left);
        rdp(&slice_pts[idx..], epsilon, &mut right);
        if !left.is_empty() {
            left.pop();
        }
        out.extend_from_slice(&left);
        out.extend_from_slice(&right);
    } else {
        out.push(a);
        out.push(b);
    }
}

fn simplify_closed_ring(pts: &[Pt], epsilon: f32) -> Vec<Pt> {
    if pts.len() <= 4 || epsilon <= 0.0 {
        return pts.to_vec();
    }
    let mut far_idx = 1_usize;
    let mut far_d = -1.0_f32;
    for (i, &p) in pts.iter().enumerate().skip(1) {
        let d = (p.x - pts[0].x).hypot(p.y - pts[0].y);
        if d > far_d {
            far_d = d;
            far_idx = i;
        }
    }
    let mut h1 = Vec::new();
    rdp(&pts[..=far_idx], epsilon, &mut h1);
    let mut second = Vec::with_capacity(pts.len() - far_idx + 1);
    second.extend_from_slice(&pts[far_idx..]);
    second.push(pts[0]);
    let mut h2 = Vec::new();
    rdp(&second, epsilon, &mut h2);
    if !h1.is_empty() {
        h1.pop();
    }
    if !h2.is_empty() {
        h2.pop();
    }
    h1.extend_from_slice(&h2);
    h1
}

fn chaikin_smooth_closed(pts: &[Pt]) -> Vec<Pt> {
    if pts.len() < 3 {
        return pts.to_vec();
    }
    let mut out = Vec::with_capacity(pts.len() * 2);
    for i in 0..pts.len() {
        let a = pts[i];
        let b = pts[(i + 1) % pts.len()];
        out.push(Pt {
            x: 0.75 * a.x + 0.25 * b.x,
            y: 0.75 * a.y + 0.25 * b.y,
        });
        out.push(Pt {
            x: 0.25 * a.x + 0.75 * b.x,
            y: 0.25 * a.y + 0.75 * b.y,
        });
    }
    out
}

fn write_trimmed_f32(dst: &mut String, v: f32) {
    let r = (v * 100.0).round() / 100.0;
    let clean = if r.abs() < 0.005 { 0.0 } else { r };
    let mut tmp = String::new();
    let _ = write!(&mut tmp, "{:.2}", clean);
    let trimmed = tmp.trim_end_matches('0').trim_end_matches('.');
    dst.push_str(if trimmed.is_empty() { "0" } else { trimmed });
}

fn append_ring_path(dst: &mut String, pts: &[Pt]) {
    if pts.len() < 3 {
        return;
    }
    for (i, &p) in pts.iter().enumerate() {
        if i > 0 {
            dst.push(' ');
        }
        dst.push(if i == 0 { 'M' } else { 'L' });
        write_trimmed_f32(dst, p.x);
        dst.push(',');
        write_trimmed_f32(dst, p.y);
    }
    dst.push_str(" Z");
}

#[inline]
fn pack_coord(x: u32, y: u32) -> u64 {
    ((x as u64) << 32) | (y as u64)
}

pub struct TracedSvgOutput {
    pub svg: String,
    pub path_count: u32,
    pub palette: Vec<[u8; 3]>,
}

/// Pure-Rust color-quantized Raster -> SVG vector tracer matching `traceRgbaToSvg`.
#[allow(clippy::too_many_arguments)]
pub fn trace_rgba_to_svg_rust(
    src: &[u8],
    w: usize,
    h: usize,
    colors: usize,
    alpha_min: u8,
    epsilon: f32,
    smooth_passes: usize,
    background: Option<&str>,
) -> TracedSvgOutput {
    let k = colors.clamp(2, 16);
    let smooth = smooth_passes.clamp(0, 2);
    let total = w * h;
    if total == 0 || src.len() < total * 4 {
        return TracedSvgOutput {
            svg: format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}"></svg>"#
            ),
            path_count: 0,
            palette: Vec::new(),
        };
    }

    let sample_step = (total / 3000).max(1);
    let mut samples: Vec<[f64; 3]> = Vec::new();
    let mut p = 0_usize;
    while p < total {
        let i = p * 4;
        if src[i + 3] >= alpha_min {
            samples.push([src[i] as f64, src[i + 1] as f64, src[i + 2] as f64]);
        }
        p += sample_step;
    }

    if samples.is_empty() {
        return TracedSvgOutput {
            svg: format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}"></svg>"#
            ),
            path_count: 0,
            palette: Vec::new(),
        };
    }

    let mut seeds: Vec<[f64; 3]> = Vec::with_capacity(k);
    seeds.push(samples[0]);
    while seeds.len() < k && seeds.len() < samples.len() {
        let mut best_idx = 0_usize;
        let mut best_d = -1.0_f64;
        for (i, s) in samples.iter().enumerate() {
            let mut min_d = f64::INFINITY;
            for c in &seeds {
                let d = (s[0] - c[0]).powi(2) + (s[1] - c[1]).powi(2) + (s[2] - c[2]).powi(2);
                if d < min_d {
                    min_d = d;
                }
            }
            if min_d > best_d {
                best_d = min_d;
                best_idx = i;
            }
        }
        seeds.push(samples[best_idx]);
    }

    for _ in 0..4 {
        let mut sr = vec![0.0_f64; seeds.len()];
        let mut sg = vec![0.0_f64; seeds.len()];
        let mut sb = vec![0.0_f64; seeds.len()];
        let mut cnt = vec![0_u32; seeds.len()];
        for s in &samples {
            let mut bi = 0_usize;
            let mut bd = f64::INFINITY;
            for (c_idx, c) in seeds.iter().enumerate() {
                let d = (s[0] - c[0]).powi(2) + (s[1] - c[1]).powi(2) + (s[2] - c[2]).powi(2);
                if d < bd {
                    bd = d;
                    bi = c_idx;
                }
            }
            sr[bi] += s[0];
            sg[bi] += s[1];
            sb[bi] += s[2];
            cnt[bi] += 1;
        }
        for c_idx in 0..seeds.len() {
            if cnt[c_idx] > 0 {
                let f = cnt[c_idx] as f64;
                seeds[c_idx] = [sr[c_idx] / f, sg[c_idx] / f, sb[c_idx] / f];
            }
        }
    }

    let mut labels = vec![-1_i16; total];
    let mut layer_counts = vec![0_u32; seeds.len()];
    for (px_idx, label_slot) in labels.iter_mut().enumerate().take(total) {
        let i = px_idx * 4;
        if src[i + 3] < alpha_min {
            continue;
        }
        let r = src[i] as f64;
        let g = src[i + 1] as f64;
        let b = src[i + 2] as f64;
        let mut bi = 0_usize;
        let mut bd = f64::INFINITY;
        for (c_idx, c) in seeds.iter().enumerate() {
            let d = (r - c[0]).powi(2) + (g - c[1]).powi(2) + (b - c[2]).powi(2);
            if d < bd {
                bd = d;
                bi = c_idx;
            }
        }
        *label_slot = bi as i16;
        layer_counts[bi] += 1;
    }

    let mut layer_order: Vec<usize> = (0..seeds.len()).collect();
    layer_order.sort_by(|&a, &b| layer_counts[b].cmp(&layer_counts[a]));

    let mut path_elements: Vec<String> = Vec::new();
    let mut palette: Vec<[u8; 3]> = Vec::new();

    for layer_idx in layer_order {
        if layer_counts[layer_idx] == 0 {
            continue;
        }
        let rgb = [
            seeds[layer_idx][0].round().clamp(0.0, 255.0) as u8,
            seeds[layer_idx][1].round().clamp(0.0, 255.0) as u8,
            seeds[layer_idx][2].round().clamp(0.0, 255.0) as u8,
        ];
        palette.push(rgb);
        let target = layer_idx as i16;

        let is_set = |x: isize, y: isize| -> bool {
            x >= 0
                && y >= 0
                && (x as usize) < w
                && (y as usize) < h
                && labels[(y as usize) * w + (x as usize)] == target
        };

        let mut adj: HashMap<u64, Vec<(u32, u32)>> = HashMap::new();
        let mut starts: Vec<u64> = Vec::new();
        let mut add_edge = |x0: u32, y0: u32, x1: u32, y1: u32| {
            let k0 = pack_coord(x0, y0);
            adj.entry(k0)
                .or_insert_with(|| {
                    starts.push(k0);
                    Vec::new()
                })
                .push((x1, y1));
        };

        for y in 0..h {
            let yi = y as isize;
            let yu = y as u32;
            for x in 0..w {
                let xi = x as isize;
                if labels[y * w + x] != target {
                    continue;
                }
                let xu = x as u32;
                if !is_set(xi, yi - 1) {
                    add_edge(xu, yu, xu + 1, yu);
                }
                if !is_set(xi + 1, yi) {
                    add_edge(xu + 1, yu, xu + 1, yu + 1);
                }
                if !is_set(xi, yi + 1) {
                    add_edge(xu + 1, yu + 1, xu, yu + 1);
                }
                if !is_set(xi - 1, yi) {
                    add_edge(xu, yu + 1, xu, yu);
                }
            }
        }

        let mut d_buf = String::new();
        for start_key in starts {
            loop {
                let next_opt = adj.get_mut(&start_key).and_then(|v| v.pop());
                let Some(mut curr) = next_opt else {
                    break;
                };
                let sx = (start_key >> 32) as u32;
                let sy = (start_key & 0xffff_ffff) as u32;
                let mut ring = vec![Pt {
                    x: sx as f32,
                    y: sy as f32,
                }];
                let mut guard = total * 2 + 16;
                while (curr.0 != sx || curr.1 != sy) && guard > 0 {
                    guard -= 1;
                    ring.push(Pt {
                        x: curr.0 as f32,
                        y: curr.1 as f32,
                    });
                    let ck = pack_coord(curr.0, curr.1);
                    let Some(nxt) = adj.get_mut(&ck).and_then(|v| v.pop()) else {
                        break;
                    };
                    curr = nxt;
                }
                if ring.len() >= 3 {
                    let mut processed = simplify_closed_ring(&ring, epsilon);
                    for _ in 0..smooth {
                        processed = chaikin_smooth_closed(&processed);
                    }
                    if processed.len() >= 3 {
                        if !d_buf.is_empty() {
                            d_buf.push(' ');
                        }
                        append_ring_path(&mut d_buf, &processed);
                    }
                }
            }
        }

        if !d_buf.is_empty() {
            path_elements.push(format!(
                "<path fill=\"#{:02x}{:02x}{:02x}\" fill-rule=\"evenodd\" d=\"{}\"/>",
                rgb[0], rgb[1], rgb[2], d_buf
            ));
        }
    }

    let bg_rect = match background {
        Some(bg) if !bg.is_empty() => format!(r#"<rect width="{w}" height="{h}" fill="{bg}"/>"#),
        _ => String::new(),
    };
    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{w}\" height=\"{h}\" viewBox=\"0 0 {w} {h}\">\n  {bg_rect}\n  "
    );
    svg.push_str(&path_elements.join("\n  "));
    svg.push_str("\n</svg>");

    TracedSvgOutput {
        svg,
        path_count: path_elements.len() as u32,
        palette,
    }
}

/// Allocates and returns a packed binary buffer:
/// `[path_count(u32 LE), palette_count(u32 LE), palette_rgb(3 * palette_count bytes), svg_len(u32 LE), svg_utf8_bytes...]`
/// Caller must free using `cz_free(ptr, *out_len_ptr)`.
///
/// # Safety
/// `src_ptr` covers `w*h*4`, `bg_ptr` (if non-null) covers `bg_len`, `out_len_ptr` is valid for 1 `usize`.
#[no_mangle]
pub unsafe extern "C" fn cz_trace_rgba_svg(
    src_ptr: *const u8,
    w: usize,
    h: usize,
    colors: usize,
    alpha_min: u8,
    epsilon: f32,
    smooth_passes: usize,
    bg_ptr: *const u8,
    bg_len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if src_ptr.is_null() || out_len_ptr.is_null() {
        return core::ptr::null_mut();
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, w * h * 4) };
    let bg_str = if !bg_ptr.is_null() && bg_len > 0 {
        let bg_bytes = unsafe { slice::from_raw_parts(bg_ptr, bg_len) };
        core::str::from_utf8(bg_bytes).ok()
    } else {
        None
    };

    let res = trace_rgba_to_svg_rust(src, w, h, colors, alpha_min, epsilon, smooth_passes, bg_str);
    let svg_bytes = res.svg.as_bytes();
    let pal_len = res.palette.len();
    let total_len = 8 + pal_len * 3 + 4 + svg_bytes.len();
    let mut buf = Vec::<u8>::with_capacity(total_len);
    buf.extend_from_slice(&res.path_count.to_le_bytes());
    buf.extend_from_slice(&(pal_len as u32).to_le_bytes());
    for c in &res.palette {
        buf.extend_from_slice(c);
    }
    buf.extend_from_slice(&(svg_bytes.len() as u32).to_le_bytes());
    buf.extend_from_slice(svg_bytes);

    let boxed = buf.into_boxed_slice();
    unsafe { *out_len_ptr = boxed.len() };
    Box::into_raw(boxed) as *mut u8
}
