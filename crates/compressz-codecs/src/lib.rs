use core::slice;
use std::collections::HashMap;
use std::io::Cursor;

use exoquant::ditherer;
use exoquant::optimizer::{self, Optimizer};
use exoquant::{Color, Quantizer, Remapper, SimpleColorSpace};
use image_webp::{ColorType as WebpColorType, WebPDecoder, WebPEncoder};
use png::{BitDepth, ColorType, Compression, Decoder, Encoder, Filter, Transformations};
use tiff::decoder::{Decoder as TiffDecoder, DecodingSampleBuffer};
use tiff::encoder::colortype as tiff_ct;
use tiff::encoder::TiffEncoder;
use zune_jpeg::zune_core::colorspace::ColorSpace as JpegColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions as JpegDecoderOptions;
use zune_jpeg::JpegDecoder;

type PaletteCandidate = (Vec<u8>, Option<Vec<u8>>, Vec<u8>);
type DecodedGifFrames = (u32, u32, Vec<u32>, Vec<Vec<u8>>);

compressz_ffi::export_cz_allocator!();

fn return_allocated(buf: Vec<u8>, out_len_ptr: *mut usize) -> *mut u8 {
    let boxed = buf.into_boxed_slice();
    unsafe { *out_len_ptr = boxed.len() };
    Box::into_raw(boxed) as *mut u8
}

fn decode_png_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| format!("{e}"))?;
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG buffer size overflow".to_string())?;
    let mut buf = vec![0_u8; buf_size];
    let info = reader.next_frame(&mut buf).map_err(|e| format!("{e}"))?;
    let raw = &buf[..info.buffer_size()];
    let rgba = match info.color_type {
        ColorType::Rgba => raw.to_vec(),
        ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            let (chunks, _) = raw.as_chunks::<3>();
            for c in chunks {
                out.extend_from_slice(&[c[0], c[1], c[2], 255]);
            }
            out
        }
        ColorType::Grayscale => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for &g in raw {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            let (chunks, _) = raw.as_chunks::<2>();
            for c in chunks {
                out.extend_from_slice(&[c[0], c[0], c[0], c[1]]);
            }
            out
        }
        ColorType::Indexed => {
            return Err("Unexpected indexed frame after EXPAND".to_string());
        }
    };
    Ok((info.width, info.height, rgba))
}

/// Lossless PNG optimizer: zeroes hidden RGB beneath alpha==0, reduces color type when exact
/// (Grayscale / RGB / Indexed <=256 colors), applies adaptive row filtering + Best DEFLATE,
/// and returns the smaller of original vs optimized.
pub fn optimize_png_bytes(input: &[u8], level: u32) -> Result<Vec<u8>, String> {
    let (w, h, mut rgba) = decode_png_rgba(input)?;
    let pixel_count = (w as usize) * (h as usize);
    if pixel_count == 0 || rgba.len() < pixel_count * 4 {
        return Err("Empty PNG image".to_string());
    }

    let mut all_opaque = true;
    let mut all_gray = true;
    let (rgba_chunks, _) = rgba.as_chunks_mut::<4>();
    for px in rgba_chunks {
        if px[3] == 0 {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
        }
        if px[3] != 255 {
            all_opaque = false;
        }
        if px[0] != px[1] || px[1] != px[2] {
            all_gray = false;
        }
    }

    let mut palette_candidate: Option<PaletteCandidate> = None;
    if level >= 2 {
        let mut color_map: HashMap<[u8; 4], u8> = HashMap::new();
        let mut pal_rgba: Vec<[u8; 4]> = Vec::new();
        let mut indices = Vec::with_capacity(pixel_count);
        let mut fits = true;
        let (px_view, _) = rgba.as_chunks::<4>();
        for &key in px_view {
            if let Some(&idx) = color_map.get(&key) {
                indices.push(idx);
            } else if pal_rgba.len() < 256 {
                let idx = pal_rgba.len() as u8;
                color_map.insert(key, idx);
                pal_rgba.push(key);
                indices.push(idx);
            } else {
                fits = false;
                break;
            }
        }
        if fits && !pal_rgba.is_empty() {
            let mut plte = Vec::with_capacity(pal_rgba.len() * 3);
            let mut trns = Vec::with_capacity(pal_rgba.len());
            let mut has_trans = false;
            for c in &pal_rgba {
                plte.extend_from_slice(&[c[0], c[1], c[2]]);
                trns.push(c[3]);
                if c[3] != 255 {
                    has_trans = true;
                }
            }
            palette_candidate = Some((plte, if has_trans { Some(trns) } else { None }, indices));
        }
    }

    let mut best = input.to_vec();

    if let Some((plte, trns, indices)) = palette_candidate {
        let mut out = Vec::new();
        {
            let mut enc = Encoder::new(&mut out, w, h);
            enc.set_color(ColorType::Indexed);
            enc.set_depth(BitDepth::Eight);
            enc.set_compression(Compression::High);
            enc.set_filter(Filter::Adaptive);
            enc.set_palette(plte);
            if let Some(t) = trns {
                enc.set_trns(t);
            }
            let mut writer = enc.write_header().map_err(|e| format!("{e}"))?;
            writer.write_image_data(&indices).map_err(|e| format!("{e}"))?;
        }
        if out.len() < best.len() {
            best = out;
        }
    }

    let (ct, payload): (ColorType, Vec<u8>) = if all_gray && all_opaque {
        let mut g = Vec::with_capacity(pixel_count);
        let (px_view, _) = rgba.as_chunks::<4>();
        for px in px_view {
            g.push(px[0]);
        }
        (ColorType::Grayscale, g)
    } else if all_gray {
        let mut ga = Vec::with_capacity(pixel_count * 2);
        let (px_view, _) = rgba.as_chunks::<4>();
        for px in px_view {
            ga.extend_from_slice(&[px[0], px[3]]);
        }
        (ColorType::GrayscaleAlpha, ga)
    } else if all_opaque {
        let mut rgb = Vec::with_capacity(pixel_count * 3);
        let (px_view, _) = rgba.as_chunks::<4>();
        for px in px_view {
            rgb.extend_from_slice(&[px[0], px[1], px[2]]);
        }
        (ColorType::Rgb, rgb)
    } else {
        (ColorType::Rgba, rgba)
    };

    let mut out = Vec::new();
    {
        let mut enc = Encoder::new(&mut out, w, h);
        enc.set_color(ct);
        enc.set_depth(BitDepth::Eight);
        enc.set_compression(Compression::High);
        enc.set_filter(Filter::Adaptive);
        let mut writer = enc.write_header().map_err(|e| format!("{e}"))?;
        writer.write_image_data(&payload).map_err(|e| format!("{e}"))?;
    }
    if out.len() < best.len() {
        best = out;
    }

    Ok(best)
}

fn quantize_frames_to_indexed(
    frames: &[&[u8]],
    w: usize,
    h: usize,
    cnum: usize,
) -> (Vec<u8>, Option<Vec<u8>>, Vec<Vec<u8>>) {
    let pixel_count = w * h;
    let mut hist = exoquant::Histogram::new();
    for frame in frames {
        let (px_view, _) = frame[..pixel_count * 4].as_chunks::<4>();
        hist.extend(px_view.iter().map(|px| Color::new(px[0], px[1], px[2], px[3])));
    }
    let colorspace = SimpleColorSpace::default();
    let mut quantizer = Quantizer::new(&hist, &colorspace);
    let target_colors = cnum.clamp(2, 256);
    while quantizer.num_colors() < target_colors {
        quantizer.step();
    }
    let raw_palette = quantizer.colors(&colorspace);
    let palette = optimizer::KMeans.optimize_palette(&colorspace, &raw_palette, &hist, 8);
    let dither = ditherer::FloydSteinberg::new();
    let remapper = Remapper::new(&palette, &colorspace, &dither);

    let mut plte = Vec::with_capacity(palette.len() * 3);
    let mut trns = Vec::with_capacity(palette.len());
    let mut has_alpha = false;
    for c in &palette {
        plte.extend_from_slice(&[c.r, c.g, c.b]);
        trns.push(c.a);
        if c.a != 255 {
            has_alpha = true;
        }
    }

    let mut frame_indices = Vec::with_capacity(frames.len());
    for frame in frames {
        let (px_view, _) = frame[..pixel_count * 4].as_chunks::<4>();
        let pixels: Vec<Color> = px_view
            .iter()
            .map(|px| Color::new(px[0], px[1], px[2], px[3]))
            .collect();
        frame_indices.push(remapper.remap(&pixels, w));
    }

    (plte, if has_alpha { Some(trns) } else { None }, frame_indices)
}

/// Encode RGBA (single frame or APNG frames) with optional quantization (`cnum == 0` => lossless RGBA).
pub fn encode_png_or_apng_bytes(
    frames: &[&[u8]],
    w: u32,
    h: u32,
    cnum: usize,
    delays_ms: &[u32],
) -> Result<Vec<u8>, String> {
    if frames.is_empty() || w == 0 || h == 0 {
        return Err("No frames to encode".to_string());
    }
    let mut out = Vec::new();
    {
        let mut enc = Encoder::new(&mut out, w, h);
        enc.set_depth(BitDepth::Eight);
        enc.set_compression(Compression::High);
        enc.set_filter(Filter::Adaptive);
        if frames.len() > 1 {
            enc.set_animated(frames.len() as u32, 0).map_err(|e| format!("{e}"))?;
        }

        if cnum > 0 {
            let (plte, trns, indexed) =
                quantize_frames_to_indexed(frames, w as usize, h as usize, cnum);
            enc.set_color(ColorType::Indexed);
            enc.set_palette(plte);
            if let Some(t) = trns {
                enc.set_trns(t);
            }
            let mut writer = enc.write_header().map_err(|e| format!("{e}"))?;
            for (i, frame_idx) in indexed.iter().enumerate() {
                if frames.len() > 1 {
                    let delay = delays_ms.get(i).copied().unwrap_or(100).clamp(1, 65535) as u16;
                    writer
                        .set_frame_delay(delay, 1000)
                        .map_err(|e| format!("{e}"))?;
                }
                writer.write_image_data(frame_idx).map_err(|e| format!("{e}"))?;
            }
        } else {
            enc.set_color(ColorType::Rgba);
            let mut writer = enc.write_header().map_err(|e| format!("{e}"))?;
            let expected = (w as usize) * (h as usize) * 4;
            for (i, frame) in frames.iter().enumerate() {
                if frames.len() > 1 {
                    let delay = delays_ms.get(i).copied().unwrap_or(100).clamp(1, 65535) as u16;
                    writer
                        .set_frame_delay(delay, 1000)
                        .map_err(|e| format!("{e}"))?;
                }
                writer
                    .write_image_data(&frame[..expected])
                    .map_err(|e| format!("{e}"))?;
            }
        }
    }
    Ok(out)
}

/// Split PNG / APNG bytes into `(width, height, Vec<rgba_frame>)`.
pub fn split_apng_frames_bytes(bytes: &[u8]) -> Result<(u32, u32, Vec<Vec<u8>>), String> {
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| format!("{e}"))?;
    let info = reader.info();
    let w = info.width;
    let h = info.height;
    let num_frames = info
        .animation_control()
        .map(|ac| ac.num_frames as usize)
        .unwrap_or(1)
        .max(1);

    let mut frames = Vec::with_capacity(num_frames);
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| "PNG buffer size overflow".to_string())?;
    let mut buf = vec![0_u8; buf_size];
    while let Ok(frame_info) = reader.next_frame(&mut buf) {
        let raw = &buf[..frame_info.buffer_size()];
        let rgba = match frame_info.color_type {
            ColorType::Rgba => raw.to_vec(),
            ColorType::Rgb => raw
                .as_chunks::<3>()
                .0
                .iter()
                .flat_map(|c| [c[0], c[1], c[2], 255])
                .collect(),
            ColorType::Grayscale => raw.iter().flat_map(|&g| [g, g, g, 255]).collect(),
            ColorType::GrayscaleAlpha => raw
                .as_chunks::<2>()
                .0
                .iter()
                .flat_map(|c| [c[0], c[0], c[0], c[1]])
                .collect(),
            ColorType::Indexed => return Err("Unexpected indexed APNG frame".to_string()),
        };
        frames.push(rgba);
        if frames.len() >= num_frames && num_frames == 1 {
            break;
        }
    }
    if frames.is_empty() {
        return Err("No PNG/APNG frames decoded".to_string());
    }
    Ok((w, h, frames))
}

pub fn encode_tiff_bytes_rust(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let needed = (w as usize) * (h as usize) * 4;
    if needed == 0 || rgba.len() < needed {
        return Err("Invalid TIFF dimensions or buffer".to_string());
    }
    let mut out = Cursor::new(Vec::new());
    let mut enc = TiffEncoder::new(&mut out).map_err(|e| format!("{e}"))?;
    enc.write_image::<tiff_ct::RGBA8>(w, h, &rgba[..needed])
        .map_err(|e| format!("{e}"))?;
    Ok(out.into_inner())
}

pub fn decode_tiff_bytes_rust(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut dec = TiffDecoder::open(Cursor::new(bytes)).map_err(|e| format!("{e}"))?;
    dec.next_image().map_err(|e| format!("{e}"))?;
    let (w, h) = dec.dimensions().map_err(|e| format!("{e}"))?;
    let ct = dec.colortype().map_err(|e| format!("{e}"))?;
    let img = dec.read_image().map_err(|e| format!("{e}"))?;

    let rgba = match (ct, img) {
        (tiff::ColorType::RGBA(8), DecodingSampleBuffer::U8(v)) => v,
        (tiff::ColorType::RGB(8), DecodingSampleBuffer::U8(v)) => v
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|c| [c[0], c[1], c[2], 255])
            .collect(),
        (tiff::ColorType::Gray(8), DecodingSampleBuffer::U8(v)) => {
            v.into_iter().flat_map(|g| [g, g, g, 255]).collect()
        }
        (tiff::ColorType::GrayA(8), DecodingSampleBuffer::U8(v)) => v
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|c| [c[0], c[0], c[0], c[1]])
            .collect(),
        (_, DecodingSampleBuffer::U8(v)) => {
            let expected = (w as usize) * (h as usize);
            if v.len() == expected * 4 {
                v
            } else if v.len() == expected * 3 {
                v.as_chunks::<3>()
                    .0
                    .iter()
                    .flat_map(|c| [c[0], c[1], c[2], 255])
                    .collect()
            } else {
                return Err(format!("Unsupported TIFF U8 layout ({:?})", ct));
            }
        }
        _ => return Err(format!("Unsupported TIFF sample bit depth ({:?})", ct)),
    };

    Ok((w, h, rgba))
}

pub fn encode_webp_lossless_bytes(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let needed = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    if needed == 0 || rgba.len() < needed {
        return Err("Invalid WebP dimensions or RGBA buffer".to_string());
    }
    let mut out = Vec::new();
    let enc = WebPEncoder::new(&mut out);
    enc.encode(&rgba[..needed], w, h, WebpColorType::Rgba8)
        .map_err(|e| format!("{e}"))?;
    Ok(out)
}

pub fn decode_webp_bytes(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut dec = WebPDecoder::new(Cursor::new(bytes)).map_err(|e| format!("{e}"))?;
    let (w, h) = dec.dimensions();
    let out_size = dec
        .output_buffer_size()
        .ok_or_else(|| "WebP output buffer overflow".to_string())?;
    let mut raw = vec![0_u8; out_size];
    dec.read_image(&mut raw).map_err(|e| format!("{e}"))?;
    let rgba = if dec.has_alpha() {
        raw
    } else {
        let mut out = Vec::with_capacity((w as usize) * (h as usize) * 4);
        for px in raw.as_chunks::<3>().0 {
            out.extend_from_slice(&[px[0], px[1], px[2], 255]);
        }
        out
    };
    Ok((w, h, rgba))
}

pub fn decode_jpeg_bytes(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let opts = JpegDecoderOptions::default().jpeg_set_out_colorspace(JpegColorSpace::RGBA);
    let mut dec = JpegDecoder::new_with_options(Cursor::new(bytes), opts);
    let rgba = dec.decode().map_err(|e| format!("{e}"))?;
    let info = dec.info().ok_or_else(|| "Missing JPEG header".to_string())?;
    Ok((u32::from(info.width), u32::from(info.height), rgba))
}

const MAX_GIF_DIM: u32 = 16_384;
const MAX_GIF_TOTAL_BYTES: usize = 64 * 1024 * 1024;

pub fn decode_gif_frames_bytes_limited(
    bytes: &[u8],
    max_frames: usize,
) -> Result<DecodedGifFrames, String> {
    let mut opts = gif::DecodeOptions::new();
    opts.set_color_output(gif::ColorOutput::RGBA);
    let mut dec = opts.read_info(Cursor::new(bytes)).map_err(|e| format!("{e}"))?;
    let w = u32::from(dec.width());
    let h = u32::from(dec.height());
    if w == 0 || h == 0 || w > MAX_GIF_DIM || h > MAX_GIF_DIM {
        return Err("Invalid or oversized GIF dimensions".to_string());
    }
    let frame_len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "GIF dimensions overflow memory".to_string())?;
    let single_frame_only = max_frames == 1;
    // Budget covers working canvas(es) + at least 1 retained frame + serialized output copy.
    let min_budget = frame_len
        .checked_mul(if single_frame_only { 3 } else { 4 })
        .and_then(|b| b.checked_add(16))
        .ok_or_else(|| "GIF frame size exceeds memory budget".to_string())?;
    if min_budget > MAX_GIF_TOTAL_BYTES {
        return Err("GIF canvas exceeds 64 MiB memory budget".to_string());
    }

    let mut canvas = vec![0_u8; frame_len];
    let mut prev_canvas = if single_frame_only {
        Vec::new()
    } else {
        vec![0_u8; frame_len]
    };
    let mut delays_ms = Vec::new();
    let mut frames = Vec::new();

    while let Some(frame) = dec.read_next_frame().map_err(|e| format!("{e}"))? {
        let next_frames = frames.len().saturating_add(1);
        // Count retained frames + final serialized output buffer + working canvas(es).
        let canvas_bytes = if single_frame_only { frame_len } else { frame_len * 2 };
        let projected_total = next_frames
            .checked_mul(frame_len)
            .and_then(|fb| fb.checked_mul(2))
            .and_then(|b| b.checked_add(12 + next_frames * 4))
            .and_then(|b| b.checked_add(canvas_bytes));
        if projected_total.is_none_or(|total| total > MAX_GIF_TOTAL_BYTES) {
            return Err("Decoded GIF exceeds 64 MiB memory budget".to_string());
        }

        let fw = usize::from(frame.width);
        let fh = usize::from(frame.height);
        let fx = usize::from(frame.left);
        let fy = usize::from(frame.top);
        if !single_frame_only && frame.dispose == gif::DisposalMethod::Previous {
            prev_canvas.copy_from_slice(&canvas);
        }

        for row in 0..fh {
            let dy = fy + row;
            if dy >= h as usize {
                break;
            }
            for col in 0..fw {
                let dx = fx + col;
                if dx >= w as usize {
                    break;
                }
                let s_off = (row * fw + col) * 4;
                let d_off = (dy * (w as usize) + dx) * 4;
                if s_off + 3 < frame.buffer.len() && frame.buffer[s_off + 3] != 0 {
                    canvas[d_off..d_off + 4].copy_from_slice(&frame.buffer[s_off..s_off + 4]);
                }
            }
        }

        frames.push(canvas.clone());
        delays_ms.push((u32::from(frame.delay) * 10).max(20));

        if max_frames > 0 && frames.len() >= max_frames {
            break;
        }

        match frame.dispose {
            gif::DisposalMethod::Background => {
                for row in 0..fh {
                    let dy = fy + row;
                    if dy >= h as usize {
                        break;
                    }
                    for col in 0..fw {
                        let dx = fx + col;
                        if dx >= w as usize {
                            break;
                        }
                        let d_off = (dy * (w as usize) + dx) * 4;
                        canvas[d_off..d_off + 4].fill(0);
                    }
                }
            }
            gif::DisposalMethod::Previous => {
                canvas.copy_from_slice(&prev_canvas);
            }
            _ => {}
        }
    }

    if frames.is_empty() {
        return Err("No GIF frames decoded".to_string());
    }
    Ok((w, h, delays_ms, frames))
}

pub fn decode_gif_frames_bytes(bytes: &[u8]) -> Result<DecodedGifFrames, String> {
    decode_gif_frames_bytes_limited(bytes, usize::MAX)
}

pub fn decode_gif_first_frame_bytes(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let (w, h, _delays, mut frames) = decode_gif_frames_bytes_limited(bytes, 1)?;
    let first = frames
        .pop()
        .ok_or_else(|| "No GIF frames decoded".to_string())?;
    Ok((w, h, first))
}

/// # Safety
/// `png_ptr` covers `len` bytes; `out_len_ptr` is valid for 1 `usize`.
#[no_mangle]
pub unsafe extern "C" fn cz_optimize_png(
    png_ptr: *const u8,
    len: usize,
    level: u32,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if png_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(png_ptr, len) };
    match optimize_png_bytes(bytes, level) {
        Ok(out) => return_allocated(out, out_len_ptr),
        Err(_) => core::ptr::null_mut(),
    }
}

/// # Safety
/// `frames_ptr` covers `frame_count * w * h * 4` bytes; `delays_ptr` covers `frame_count` `u32`s; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_encode_png_apng(
    frames_ptr: *const u8,
    frame_count: usize,
    w: u32,
    h: u32,
    cnum: usize,
    delays_ptr: *const u32,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if frames_ptr.is_null() || out_len_ptr.is_null() || frame_count == 0 || w == 0 || h == 0 {
        return core::ptr::null_mut();
    }
    let frame_bytes = (w as usize) * (h as usize) * 4;
    let all = unsafe { slice::from_raw_parts(frames_ptr, frame_count * frame_bytes) };
    let frames: Vec<&[u8]> = (0..frame_count)
        .map(|i| &all[i * frame_bytes..(i + 1) * frame_bytes])
        .collect();
    let delays = if delays_ptr.is_null() {
        &[]
    } else {
        unsafe { slice::from_raw_parts(delays_ptr, frame_count) }
    };
    match encode_png_or_apng_bytes(&frames, w, h, cnum, delays) {
        Ok(out) => return_allocated(out, out_len_ptr),
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), frame_count(u32 LE), rgba_frames...]`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_split_apng(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match split_apng_frames_bytes(bytes) {
        Ok((w, h, frames)) => {
            let frame_len = (w as usize) * (h as usize) * 4;
            let mut out = Vec::with_capacity(12 + frames.len() * frame_len);
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&(frames.len() as u32).to_le_bytes());
            for f in frames {
                out.extend_from_slice(&f[..frame_len]);
            }
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

/// # Safety
/// `rgba_ptr` covers `w * h * 4` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_encode_tiff(
    rgba_ptr: *const u8,
    w: u32,
    h: u32,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if rgba_ptr.is_null() || out_len_ptr.is_null() {
        return core::ptr::null_mut();
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, (w as usize) * (h as usize) * 4) };
    match encode_tiff_bytes_rust(rgba, w, h) {
        Ok(out) => return_allocated(out, out_len_ptr),
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), rgba...]`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_decode_tiff(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match decode_tiff_bytes_rust(bytes) {
        Ok((w, h, rgba)) => {
            let mut out = Vec::with_capacity(8 + rgba.len());
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&rgba);
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

/// # Safety
/// `rgba_ptr` covers `w * h * 4` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_encode_webp_lossless(
    rgba_ptr: *const u8,
    w: u32,
    h: u32,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if rgba_ptr.is_null() || out_len_ptr.is_null() || w == 0 || h == 0 {
        return core::ptr::null_mut();
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, (w as usize) * (h as usize) * 4) };
    match encode_webp_lossless_bytes(rgba, w, h) {
        Ok(out) => return_allocated(out, out_len_ptr),
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), rgba...]`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_decode_webp(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match decode_webp_bytes(bytes) {
        Ok((w, h, rgba)) => {
            let mut out = Vec::with_capacity(8 + rgba.len());
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&rgba);
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), rgba...]`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_decode_jpeg(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match decode_jpeg_bytes(bytes) {
        Ok((w, h, rgba)) => {
            let mut out = Vec::with_capacity(8 + rgba.len());
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&rgba);
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), frame_count(u32 LE), delays_ms(u32 LE * frame_count), rgba_frames...]`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_decode_gif(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match decode_gif_frames_bytes(bytes) {
        Ok((w, h, delays, frames)) => {
            let Some(frame_len) = (w as usize).checked_mul(h as usize).and_then(|p| p.checked_mul(4)) else {
                return core::ptr::null_mut();
            };
            let Some(total_len) = frames
                .len()
                .checked_mul(frame_len)
                .and_then(|fb| fb.checked_add(12 + delays.len() * 4))
            else {
                return core::ptr::null_mut();
            };
            if total_len > MAX_GIF_TOTAL_BYTES {
                return core::ptr::null_mut();
            }
            let mut out = Vec::with_capacity(total_len);
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&(frames.len() as u32).to_le_bytes());
            for d in delays {
                out.extend_from_slice(&d.to_le_bytes());
            }
            for f in frames {
                out.extend_from_slice(&f[..frame_len]);
            }
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

/// Returns `[w(u32 LE), h(u32 LE), rgba...]` for only the first GIF frame.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid.
#[no_mangle]
pub unsafe extern "C" fn cz_decode_gif_first_frame(
    bytes_ptr: *const u8,
    len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() || len == 0 {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    match decode_gif_first_frame_bytes(bytes) {
        Ok((w, h, rgba)) => {
            let mut out = Vec::with_capacity(8 + rgba.len());
            out.extend_from_slice(&w.to_le_bytes());
            out.extend_from_slice(&h.to_le_bytes());
            out.extend_from_slice(&rgba);
            return_allocated(out, out_len_ptr)
        }
        Err(_) => core::ptr::null_mut(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_png_optimize_quantize_apng_tiff_roundtrip() {
        let w = 16_u32;
        let h = 16_u32;
        let mut rgba = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                rgba.extend_from_slice(&[(x * 16) as u8, (y * 16) as u8, 128, 255]);
            }
        }
        let raw_png = encode_png_or_apng_bytes(&[&rgba], w, h, 0, &[]).unwrap();
        let opt_png = optimize_png_bytes(&raw_png, 3).unwrap();
        assert!(opt_png.len() <= raw_png.len());
        let (_dw, _dh, dec_rgba) = decode_png_rgba(&opt_png).unwrap();
        assert_eq!(dec_rgba, rgba);

        let q_png = encode_png_or_apng_bytes(&[&rgba], w, h, 32, &[]).unwrap();
        let (qw, qh, q_frames) = split_apng_frames_bytes(&q_png).unwrap();
        assert_eq!((qw, qh, q_frames.len()), (w, h, 1));

        let apng = encode_png_or_apng_bytes(&[&rgba, &rgba], w, h, 64, &[50, 50]).unwrap();
        let (_aw, _ah, a_frames) = split_apng_frames_bytes(&apng).unwrap();
        assert_eq!(a_frames.len(), 2);

        let tif = encode_tiff_bytes_rust(&rgba, w, h).unwrap();
        let (tw, th, t_rgba) = decode_tiff_bytes_rust(&tif).unwrap();
        assert_eq!((tw, th), (w, h));
        assert_eq!(t_rgba, rgba);

        let webp = encode_webp_lossless_bytes(&rgba, w, h).unwrap();
        let (ww, wh, w_rgba) = decode_webp_bytes(&webp).unwrap();
        assert_eq!((ww, wh), (w, h));
        assert_eq!(w_rgba, rgba);
    }

    fn build_tiled_rgb8_extra_sample_tiff_17x2() -> (Vec<u8>, Vec<u8>) {
        let w = 17_usize;
        let h = 2_usize;
        let tile_w = 16_usize;
        let tile_h = 16_usize;
        let tile_bytes = tile_w * tile_h * 4;

        let mut expected_rgba = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                expected_rgba.extend_from_slice(&[
                    (10 + x) as u8,
                    (100 + y * 50) as u8,
                    (200 - x * 3) as u8,
                    255,
                ]);
            }
        }

        let mut tile0 = vec![0xDE_u8; tile_bytes];
        for y in 0..h {
            for x in 0..tile_w {
                let dst = (y * tile_w + x) * 4;
                let src = (y * w + x) * 4;
                tile0[dst] = expected_rgba[src];
                tile0[dst + 1] = expected_rgba[src + 1];
                tile0[dst + 2] = expected_rgba[src + 2];
                tile0[dst + 3] = 0x55; // unspecified extra sample
            }
        }

        let mut tile1 = vec![0xDE_u8; tile_bytes];
        for y in 0..h {
            // Column 0 of tile 1 is image x = 16
            let dst0 = y * tile_w * 4;
            let src = (y * w + 16) * 4;
            tile1[dst0] = expected_rgba[src];
            tile1[dst0 + 1] = expected_rgba[src + 1];
            tile1[dst0 + 2] = expected_rgba[src + 2];
            tile1[dst0 + 3] = 0x55;
            // Columns 1..16 are horizontal right-edge tile padding
            for x in 1..tile_w {
                let dst = (y * tile_w + x) * 4;
                tile1[dst] = 0xAA;
                tile1[dst + 1] = 0xBB;
                tile1[dst + 2] = 0xCC;
                tile1[dst + 3] = 0xDD;
            }
        }

        let num_entries: u16 = 12;
        let ifd_start = 8_u32;
        let extra_data_start = ifd_start + 2 + u32::from(num_entries) * 12 + 4;
        let bps_offset = extra_data_start;
        let tile_offsets_offset = bps_offset + 8;
        let tile_counts_offset = tile_offsets_offset + 8;
        let tile0_offset = tile_counts_offset + 8;
        let tile1_offset = tile0_offset + tile_bytes as u32;

        let mut tif = Vec::with_capacity(tile1_offset as usize + tile_bytes);
        tif.extend_from_slice(b"II");
        tif.extend_from_slice(&42_u16.to_le_bytes());
        tif.extend_from_slice(&ifd_start.to_le_bytes());
        tif.extend_from_slice(&num_entries.to_le_bytes());

        let mut push_entry = |tag: u16, ty: u16, count: u32, val: u32| {
            tif.extend_from_slice(&tag.to_le_bytes());
            tif.extend_from_slice(&ty.to_le_bytes());
            tif.extend_from_slice(&count.to_le_bytes());
            tif.extend_from_slice(&val.to_le_bytes());
        };
        push_entry(256, 4, 1, w as u32); // ImageWidth
        push_entry(257, 4, 1, h as u32); // ImageLength
        push_entry(258, 3, 4, bps_offset); // BitsPerSample
        push_entry(259, 3, 1, 1); // Compression = None
        push_entry(262, 3, 1, 2); // PhotometricInterpretation = RGB
        push_entry(277, 3, 1, 4); // SamplesPerPixel
        push_entry(284, 3, 1, 1); // PlanarConfiguration = Chunky
        push_entry(322, 4, 1, tile_w as u32); // TileWidth
        push_entry(323, 4, 1, tile_h as u32); // TileLength
        push_entry(324, 4, 2, tile_offsets_offset); // TileOffsets
        push_entry(325, 4, 2, tile_counts_offset); // TileByteCounts
        push_entry(338, 3, 1, 0); // ExtraSamples = Unspecified
        tif.extend_from_slice(&0_u32.to_le_bytes()); // next IFD = 0

        for _ in 0..4 {
            tif.extend_from_slice(&8_u16.to_le_bytes());
        }
        tif.extend_from_slice(&tile0_offset.to_le_bytes());
        tif.extend_from_slice(&tile1_offset.to_le_bytes());
        tif.extend_from_slice(&(tile_bytes as u32).to_le_bytes());
        tif.extend_from_slice(&(tile_bytes as u32).to_le_bytes());
        tif.extend_from_slice(&tile0);
        tif.extend_from_slice(&tile1);

        (tif, expected_rgba)
    }

    #[test]
    fn test_tiff_tiled_17x2_rgb8_unspecified_extra_sample_no_right_edge_corruption() {
        let (tif, expected_rgba) = build_tiled_rgb8_extra_sample_tiff_17x2();
        let (w, h, actual_rgba) = decode_tiff_bytes_rust(&tif).unwrap();
        assert_eq!((w, h), (17, 2));
        assert_eq!(actual_rgba, expected_rgba);
    }

    #[test]
    fn test_gif_budget_and_first_frame() {
        let gif_1x1: &[u8] = &[
            0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
            0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
        ];
        let (w, h, rgba) = decode_gif_first_frame_bytes(gif_1x1).unwrap();
        assert_eq!((w, h), (1, 1));
        assert_eq!(rgba, vec![255, 0, 0, 255]);

        // Logical screen 5000x5000 (100 MiB RGBA) exceeds the 64 MiB budget before allocation.
        let mut oversized_gif = gif_1x1.to_vec();
        oversized_gif[6..8].copy_from_slice(&5000_u16.to_le_bytes());
        oversized_gif[8..10].copy_from_slice(&5000_u16.to_le_bytes());
        assert!(decode_gif_frames_bytes(&oversized_gif).is_err());
        assert!(decode_gif_first_frame_bytes(&oversized_gif).is_err());
    }
}
