use core::{ptr, slice};

use avif_serialize::{constants as avif_const, Aviffy};
use rav1e::color::{ChromaSamplePosition, ChromaSampling, ColorDescription, ColorPrimaries, MatrixCoefficients, TransferCharacteristics};
use rav1e::prelude::*;

compressz_ffi::export_cz_allocator!();

fn return_allocated(buf: Vec<u8>, out_len_ptr: *mut u32) -> *mut u8 {
    let boxed = buf.into_boxed_slice();
    if !out_len_ptr.is_null() {
        unsafe { *out_len_ptr = u32::try_from(boxed.len()).unwrap_or(0) };
    }
    Box::into_raw(boxed) as *mut u8
}

/// Convert RGBA8 (straight alpha) into planar YUV 4:2:0 (BT.709 limited range) + optional alpha plane.
fn rgba_to_yuv420_bt709(rgba: &[u8], width: usize, height: usize) -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, bool) {
    let uv_w = width.div_ceil(2);
    let uv_h = height.div_ceil(2);
    let mut y_plane = vec![0_u8; width * height];
    let mut u_plane = vec![128_u8; uv_w * uv_h];
    let mut v_plane = vec![128_u8; uv_w * uv_h];
    let mut a_plane = vec![255_u8; width * height];
    let mut has_alpha = false;

    for y in 0..height {
        for x in 0..width {
            let i = (y * width + x) * 4;
            let r = rgba[i] as f32;
            let g = rgba[i + 1] as f32;
            let b = rgba[i + 2] as f32;
            let a = rgba[i + 3];
            a_plane[y * width + x] = a;
            if a < 255 {
                has_alpha = true;
            }
            // BT.709 limited-range luma (16..235)
            let yv = 16.0 + 0.182_585_9 * r + 0.614_230_6 * g + 0.062_007_1 * b;
            y_plane[y * width + x] = yv.round().clamp(16.0, 235.0) as u8;
        }
    }

    for uy in 0..uv_h {
        let y0 = uy * 2;
        let y1 = (y0 + 1).min(height - 1);
        for ux in 0..uv_w {
            let x0 = ux * 2;
            let x1 = (x0 + 1).min(width - 1);
            let coords = [(x0, y0), (x1, y0), (x0, y1), (x1, y1)];
            let (mut sr, mut sg, mut sb) = (0.0_f32, 0.0_f32, 0.0_f32);
            for (cx, cy) in coords {
                let i = (cy * width + cx) * 4;
                sr += rgba[i] as f32;
                sg += rgba[i + 1] as f32;
                sb += rgba[i + 2] as f32;
            }
            let r = sr * 0.25;
            let g = sg * 0.25;
            let b = sb * 0.25;
            // BT.709 limited-range chroma (16..240)
            let u = 128.0 - 0.100_643_7 * r - 0.338_572 * g + 0.439_215_7 * b;
            let v = 128.0 + 0.439_215_7 * r - 0.398_942_2 * g - 0.040_273_5 * b;
            u_plane[uy * uv_w + ux] = u.round().clamp(16.0, 240.0) as u8;
            v_plane[uy * uv_w + ux] = v.round().clamp(16.0, 240.0) as u8;
        }
    }

    (y_plane, u_plane, v_plane, a_plane, has_alpha)
}

struct VideoConfigParams {
    width: usize,
    height: usize,
    quantizer: usize,
    speed: u8,
    fps_num: u64,
    fps_den: u64,
    still_picture: bool,
    keyint: u64,
}

fn build_video_config(p: VideoConfigParams) -> Config {
    let mut speed_settings = SpeedSettings::from_preset(p.speed.min(10));
    speed_settings.rdo_lookahead_frames = if p.still_picture { 1 } else { 10 };

    let enc = EncoderConfig {
        width: p.width,
        height: p.height,
        bit_depth: 8,
        chroma_sampling: ChromaSampling::Cs420,
        chroma_sample_position: ChromaSamplePosition::Unknown,
        pixel_range: PixelRange::Limited,
        color_description: Some(ColorDescription {
            color_primaries: ColorPrimaries::BT709,
            transfer_characteristics: TransferCharacteristics::SRGB,
            matrix_coefficients: MatrixCoefficients::BT709,
        }),
        still_picture: p.still_picture,
        time_base: Rational { num: p.fps_den.max(1), den: p.fps_num.max(1) },
        min_key_frame_interval: if p.still_picture { 1 } else { p.keyint.min(240) },
        max_key_frame_interval: if p.still_picture { 1 } else { p.keyint.max(1) },
        quantizer: p.quantizer.clamp(1, 255),
        min_quantizer: 1,
        speed_settings,
        low_latency: !p.still_picture,
        ..Default::default()
    };

    Config::new().with_encoder_config(enc).with_threads(1)
}

fn encode_single_yuv_still(
    width: usize,
    height: usize,
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    quantizer: usize,
    speed: u8,
) -> Result<Vec<u8>, String> {
    let cfg = build_video_config(VideoConfigParams {
        width,
        height,
        quantizer,
        speed,
        fps_num: 1,
        fps_den: 1,
        still_picture: true,
        keyint: 1,
    });
    let mut ctx: Context<u8> = cfg.new_context().map_err(|e| format!("rav1e init: {e}"))?;
    let mut frame = ctx.new_frame();
    frame.planes[0].copy_from_raw_u8(y_plane, width, 1);
    frame.planes[1].copy_from_raw_u8(u_plane, width.div_ceil(2), 1);
    frame.planes[2].copy_from_raw_u8(v_plane, width.div_ceil(2), 1);
    ctx.send_frame(frame).map_err(|e| format!("rav1e send_frame: {e}"))?;
    ctx.flush();
    let pkt = ctx.receive_packet().map_err(|e| format!("rav1e receive_packet: {e}"))?;
    Ok(pkt.data)
}

fn encode_single_alpha_still(
    width: usize,
    height: usize,
    a_plane: &[u8],
    quantizer: usize,
    speed: u8,
) -> Result<Vec<u8>, String> {
    let mut speed_settings = SpeedSettings::from_preset(speed.min(10));
    speed_settings.rdo_lookahead_frames = 1;
    let enc = EncoderConfig {
        width,
        height,
        bit_depth: 8,
        chroma_sampling: ChromaSampling::Cs400,
        pixel_range: PixelRange::Full,
        still_picture: true,
        time_base: Rational { num: 1, den: 1 },
        quantizer: quantizer.clamp(1, 255),
        min_quantizer: 1,
        speed_settings,
        ..Default::default()
    };
    let cfg = Config::new().with_encoder_config(enc).with_threads(1);
    let mut ctx: Context<u8> = cfg.new_context().map_err(|e| format!("rav1e alpha init: {e}"))?;
    let mut frame = ctx.new_frame();
    frame.planes[0].copy_from_raw_u8(a_plane, width, 1);
    ctx.send_frame(frame).map_err(|e| format!("rav1e alpha send: {e}"))?;
    ctx.flush();
    let pkt = ctx.receive_packet().map_err(|e| format!("rav1e alpha recv: {e}"))?;
    Ok(pkt.data)
}

/// Encode RGBA8 pixels into a valid AVIF (ISOBMFF) still image using pure-Rust `rav1e` + `avif-serialize`.
pub fn encode_avif_bytes(rgba: &[u8], width: u32, height: u32, quality: f32, speed: u8) -> Result<Vec<u8>, String> {
    let w = width as usize;
    let h = height as usize;
    let needed = w
        .checked_mul(h)
        .and_then(|p| p.checked_mul(4))
        .ok_or_else(|| "AVIF image size overflow".to_string())?;
    if needed == 0 || rgba.len() < needed {
        return Err("Invalid RGBA dimensions or buffer length".to_string());
    }
    let q_clamped = quality.clamp(1.0, 100.0);
    // Map 1..100 visual quality to rav1e quantizer (0..255, lower is better)
    let quantizer = (255.0 - (q_clamped / 100.0) * 235.0).round() as usize;
    let (y_plane, u_plane, v_plane, a_plane, has_alpha) = rgba_to_yuv420_bt709(rgba, w, h);

    let color_data = encode_single_yuv_still(w, h, &y_plane, &u_plane, &v_plane, quantizer, speed)?;
    let alpha_data = if has_alpha {
        let alpha_q = (quantizer / 2).max(8);
        Some(encode_single_alpha_still(w, h, &a_plane, alpha_q, speed)?)
    } else {
        None
    };

    let mut aviffy = Aviffy::new();
    aviffy
        .set_bit_depth(8)
        .set_chroma_subsampling((true, true))
        .set_full_color_range(false)
        .set_color_primaries(avif_const::ColorPrimaries::Bt709)
        .set_transfer_characteristics(avif_const::TransferCharacteristics::Srgb)
        .set_matrix_coefficients(avif_const::MatrixCoefficients::Bt709)
        .set_premultiplied_alpha(false);
    Ok(aviffy.to_vec(&color_data, alpha_data.as_deref(), width, height, 8))
}

/// Exported C ABI: encode RGBA8 image to AVIF bytes (`[status][payload...]`).
///
/// # Safety
/// `rgba_ptr` must be valid for `width * height * 4` bytes; `out_len_ptr` valid for one `u32`.
#[no_mangle]
pub unsafe extern "C" fn cz_encode_avif(
    rgba_ptr: *const u8,
    width: u32,
    height: u32,
    quality: f32,
    speed: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let res = (|| {
        let needed = (width as usize)
            .checked_mul(height as usize)
            .and_then(|p| p.checked_mul(4))
            .ok_or_else(|| "AVIF image size overflow".to_string())?;
        if rgba_ptr.is_null() || needed == 0 {
            return Err("Null or empty RGBA buffer".to_string());
        }
        let rgba = unsafe { slice::from_raw_parts(rgba_ptr, needed) };
        encode_avif_bytes(rgba, width, height, quality, speed.min(10) as u8)
    })();
    unsafe { compressz_ffi::finish_status(res, out_len_ptr) }
}

// ── Streaming AV1 Video Encoder (low-overhead OBU packets for Mediabunny) ──

pub struct Av1EncoderSession {
    ctx: Context<u8>,
    width: usize,
    height: usize,
}

#[no_mangle]
pub extern "C" fn cz_av1_enc_new(
    width: u32,
    height: u32,
    fps_num: u32,
    fps_den: u32,
    quantizer: u32,
    speed: u32,
    keyint: u32,
) -> *mut Av1EncoderSession {
    if width == 0 || height == 0 {
        return ptr::null_mut();
    }
    let cfg = build_video_config(VideoConfigParams {
        width: width as usize,
        height: height as usize,
        quantizer: quantizer.clamp(1, 255) as usize,
        speed: speed.min(10) as u8,
        fps_num: u64::from(fps_num.max(1)),
        fps_den: u64::from(fps_den.max(1)),
        still_picture: false,
        keyint: u64::from(keyint.max(1)),
    });
    match cfg.new_context::<u8>() {
        Ok(ctx) => Box::into_raw(Box::new(Av1EncoderSession {
            ctx,
            width: width as usize,
            height: height as usize,
        })),
        Err(_) => ptr::null_mut(),
    }
}

/// Return the raw `av1C` sequence header metadata bytes needed for MP4/WebM muxing.
///
/// # Safety
/// `handle` must come from `cz_av1_enc_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn cz_av1_enc_container_seq_hdr(
    handle: *const Av1EncoderSession,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if handle.is_null() {
        return ptr::null_mut();
    }
    let hdr = unsafe { (*handle).ctx.container_sequence_header() };
    return_allocated(hdr, out_len_ptr)
}

/// Push one RGBA8 video frame into the `rav1e` encoder. Returns `0` on ok, `1` if queue full
/// (caller should drain packets first), negative on error.
///
/// # Safety
/// `handle` must be valid; `rgba_ptr` must be valid for `width * height * 4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_av1_enc_push_rgba(
    handle: *mut Av1EncoderSession,
    rgba_ptr: *const u8,
    rgba_len: usize,
) -> i32 {
    if handle.is_null() || rgba_ptr.is_null() {
        return -1;
    }
    let sess = unsafe { &mut *handle };
    let needed = match sess.width.checked_mul(sess.height).and_then(|p| p.checked_mul(4)) {
        Some(n) => n,
        None => return -2,
    };
    if rgba_len < needed {
        return -3;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, needed) };
    let (y_plane, u_plane, v_plane, _, _) = rgba_to_yuv420_bt709(rgba, sess.width, sess.height);
    let mut frame = sess.ctx.new_frame();
    frame.planes[0].copy_from_raw_u8(&y_plane, sess.width, 1);
    frame.planes[1].copy_from_raw_u8(&u_plane, sess.width.div_ceil(2), 1);
    frame.planes[2].copy_from_raw_u8(&v_plane, sess.width.div_ceil(2), 1);
    match sess.ctx.send_frame(frame) {
        Ok(()) => 0,
        Err(EncoderStatus::EnoughData) => 1,
        Err(_) => -4,
    }
}

/// Signal end-of-stream so buffered frames are emitted on subsequent receive calls.
///
/// # Safety
/// `handle` must be valid.
#[no_mangle]
pub unsafe extern "C" fn cz_av1_enc_flush(handle: *mut Av1EncoderSession) {
    if !handle.is_null() {
        unsafe { (*handle).ctx.flush() };
    }
}

/// Poll the next encoded AV1 packet.
/// Layout on success: `[status=0][is_key:u8][input_frameno:u64 LE][obu_bytes...]`.
/// Returns `status=1` (need more data), `status=2` (limit reached / EOF), or null on fatal error.
///
/// # Safety
/// `handle` must be valid; `out_len_ptr` valid for one `u32`.
#[no_mangle]
pub unsafe extern "C" fn cz_av1_enc_receive_packet(
    handle: *mut Av1EncoderSession,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if handle.is_null() {
        return ptr::null_mut();
    }
    let sess = unsafe { &mut *handle };
    match sess.ctx.receive_packet() {
        Ok(pkt) => {
            let mut out = Vec::with_capacity(10 + pkt.data.len());
            out.push(0); // status = packet
            out.push(u8::from(pkt.frame_type == FrameType::KEY));
            out.extend_from_slice(&pkt.input_frameno.to_le_bytes());
            out.extend_from_slice(&pkt.data);
            return_allocated(out, out_len_ptr)
        }
        Err(EncoderStatus::NeedMoreData) | Err(EncoderStatus::Encoded) => {
            return_allocated(vec![1], out_len_ptr)
        }
        Err(EncoderStatus::LimitReached) => return_allocated(vec![2], out_len_ptr),
        Err(_) => ptr::null_mut(),
    }
}

/// Free an `Av1EncoderSession` previously allocated by `cz_av1_enc_new`.
///
/// # Safety
/// `handle` must be null or returned once by `cz_av1_enc_new`.
#[no_mangle]
pub unsafe extern "C" fn cz_av1_enc_free(handle: *mut Av1EncoderSession) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_avif_opaque_and_alpha() {
        let w = 16_u32;
        let h = 16_u32;
        let mut rgba = vec![0_u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                rgba[i] = (x * 16) as u8;
                rgba[i + 1] = (y * 16) as u8;
                rgba[i + 2] = 128;
                rgba[i + 3] = 255;
            }
        }
        let avif = encode_avif_bytes(&rgba, w, h, 70.0, 10).expect("opaque avif");
        assert!(avif.len() > 64);
        assert_eq!(&avif[4..12], b"ftypavif");

        rgba[3] = 120;
        let avif_alpha = encode_avif_bytes(&rgba, w, h, 70.0, 10).expect("alpha avif");
        assert!(avif_alpha.len() > avif.len());
    }

    #[test]
    fn streaming_av1_emits_keyframe_and_seq_hdr() {
        let handle = cz_av1_enc_new(32, 32, 30, 1, 100, 10, 30);
        assert!(!handle.is_null());
        let mut len: u32 = 0;
        let hdr_ptr = unsafe { cz_av1_enc_container_seq_hdr(handle, &mut len) };
        assert!(!hdr_ptr.is_null() && len > 0);
        unsafe { cz_free(hdr_ptr, len as usize) };

        let rgba = vec![120_u8; 32 * 32 * 4];
        assert_eq!(unsafe { cz_av1_enc_push_rgba(handle, rgba.as_ptr(), rgba.len()) }, 0);
        unsafe { cz_av1_enc_flush(handle) };

        let mut got_key = false;
        for _ in 0..16 {
            let mut plen: u32 = 0;
            let pptr = unsafe { cz_av1_enc_receive_packet(handle, &mut plen) };
            assert!(!pptr.is_null() && plen >= 1);
            let bytes = unsafe { slice::from_raw_parts(pptr, plen as usize) };
            let status = bytes[0];
            if status == 0 {
                assert!(bytes.len() > 10);
                if bytes[1] == 1 {
                    got_key = true;
                }
            }
            unsafe { cz_free(pptr, plen as usize) };
            if status == 2 {
                break;
            }
        }
        assert!(got_key, "expected at least one AV1 keyframe packet");
        unsafe { cz_av1_enc_free(handle) };
    }
}
