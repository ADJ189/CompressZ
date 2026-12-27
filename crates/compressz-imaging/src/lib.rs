pub mod compare;
pub mod dither;
pub mod filters;
pub mod geometry_vision;
pub mod qoi_stego_proc;
pub mod resample;
pub mod tracer;

compressz_ffi::export_cz_allocator!();

#[cfg(test)]
mod tests {
    use crate::compare::{compare_metrics_slice, render_pixel_diff_slice};
    use crate::dither::{dither_floyd_steinberg_slice, dither_rgba_slice, DitherAlgo};
    use crate::filters::{
        analyze_content_complexity_slice, apply_cube_lut_slice, blur_rgba_slice,
        kuwahara_rgba_slice,
    };
    use crate::geometry_vision::{
        detect_content_bounds_slice, detect_doc_quad_slice, inpaint_harmonic_slice,
        sauvola_binarize_slice,
    };
    use crate::qoi_stego_proc::{
        dhash64_slice, histogram_rgba_slice, qoi_decode_slice, qoi_encode_slice,
        render_procedural_slice, stego_embed_slice, stego_extract_slice,
    };
    use crate::resample::{resample_lanczos3_slice, resample_rgba_slice, ResampleKernel};
    use crate::tracer::trace_rgba_to_svg_rust;

    #[test]
    fn test_lanczos3_preserves_solid_color() {
        let src = [42_u8, 128, 210, 255].repeat(8 * 8);
        let mut dst = vec![0_u8; 4 * 4 * 4];
        resample_lanczos3_slice(&src, 8, 8, &mut dst, 4, 4);
        for px in dst.as_chunks::<4>().0 {
            assert_eq!(px, &[42, 128, 210, 255]);
        }

        let mut dst_lin = vec![0_u8; 4 * 4 * 4];
        resample_rgba_slice(&src, 8, 8, &mut dst_lin, 4, 4, ResampleKernel::Mitchell, true);
        for px in dst_lin.as_chunks::<4>().0 {
            assert_eq!(px, &[42, 128, 210, 255]);
        }
    }

    #[test]
    fn test_inpaint_fills_hole() {
        let mut rgba = [60_u8, 140, 220, 255].repeat(16 * 16);
        let mut mask = vec![0_u8; 16 * 16];
        for y in 6..=9 {
            for x in 6..=9 {
                let p = y * 16 + x;
                rgba[p * 4] = 255;
                rgba[p * 4 + 1] = 0;
                rgba[p * 4 + 2] = 255;
                mask[p] = 1;
            }
        }
        inpaint_harmonic_slice(&mut rgba, &mask, 16, 16, 20);
        let center = (7 * 16 + 7) * 4;
        assert!((rgba[center] as i32 - 60).abs() <= 2);
        assert!((rgba[center + 1] as i32 - 140).abs() <= 2);
        assert!((rgba[center + 2] as i32 - 220).abs() <= 2);
    }

    #[test]
    fn test_dither_all_and_histogram_sum() {
        let mut rgba = Vec::with_capacity(16 * 16 * 4);
        for i in 0..(16 * 16) {
            let v = (i % 256) as u8;
            rgba.extend_from_slice(&[v, v, v, 255]);
        }
        let mut bins = vec![0_u32; 1024];
        histogram_rgba_slice(&rgba, &mut bins);
        let sum_r: u32 = bins[0..256].iter().sum();
        assert_eq!(sum_r, 256);

        let mut fs = rgba.clone();
        dither_floyd_steinberg_slice(&mut fs, 16, 16, 2, true);
        for px in fs.as_chunks::<4>().0 {
            assert!(px[0] == 0 || px[0] == 255);
        }

        for algo in [
            DitherAlgo::Bayer4,
            DitherAlgo::Bayer16,
            DitherAlgo::Ign,
            DitherAlgo::Atkinson,
            DitherAlgo::Ostromoukhov,
        ] {
            let mut copy = rgba.clone();
            dither_rgba_slice(&mut copy, 16, 16, algo, 2, true, true);
            for px in copy.as_chunks::<4>().0 {
                assert!(px[0] == 0 || px[0] == 255);
            }
        }
    }

    #[test]
    fn test_dhash64_gradient() {
        let mut rgba = Vec::with_capacity(18 * 16 * 4);
        for _y in 0..16 {
            for x in 0..18 {
                let g = (x * 14) as u8;
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
        }
        assert_eq!(dhash64_slice(&rgba, 18, 16), 0);
    }

    #[test]
    fn test_qoi_stego_compare_blur_tracer() {
        let src: Vec<u8> = (0..(16 * 16))
            .flat_map(|i| [(i * 7) as u8, (i * 13) as u8, (i * 29) as u8, 255])
            .collect();
        let mut enc = vec![0_u8; 14 + 16 * 16 * 5 + 8];
        let enc_len = qoi_encode_slice(&src, 16, 16, 4, &mut enc);
        assert!(enc_len > 22);
        let mut dec = vec![0_u8; src.len()];
        assert_eq!(qoi_decode_slice(&enc[..enc_len], &mut dec), Some((16, 16, 4)));
        assert_eq!(dec, src);

        let mut stego = src.clone();
        stego_embed_slice(&mut stego, b"CZSG_HELLO");
        let mut out_pkt = [0_u8; 10];
        stego_extract_slice(&stego, &mut out_pkt);
        assert_eq!(&out_pkt, b"CZSG_HELLO");

        let m = compare_metrics_slice(&src, &src, 16, 16);
        assert!((m[0] - 1.0).abs() < 1e-6);
        assert!(m[1].is_infinite());

        let mut diff = vec![0_u8; src.len()];
        render_pixel_diff_slice(&src, &stego, &mut diff, 16, 16, 4.0);
        assert_eq!(diff[3], 255);

        let mut blurred = vec![0_u8; src.len()];
        blur_rgba_slice(&src, &mut blurred, 16, 16, 1.5, true);
        let mut painterly = vec![0_u8; src.len()];
        kuwahara_rgba_slice(&src, &mut painterly, 16, 16, 2, 0);

        let mut lut_px = [255_u8, 0, 0, 255];
        let swap_lut = [
            0.0_f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0,
            0.0, 1.0, 1.0, 1.0, 0.0, 1.0, 1.0, 1.0,
        ];
        apply_cube_lut_slice(&mut lut_px, &swap_lut, 2, [0.0; 3], [1.0; 3], 1.0);
        assert_eq!(lut_px, [0, 0, 255, 255]);

        let mut proc_buf = vec![0_u8; 16 * 16 * 4];
        render_procedural_slice(0, 16, 16, 1.0, 24, 1.0, &mut proc_buf);
        let quad = detect_doc_quad_slice(&proc_buf, 16, 16);
        assert!(quad[8] >= 0);

        let traced = trace_rgba_to_svg_rust(&src, 16, 16, 4, 32, 0.75, 1, None);
        assert!(traced.path_count >= 1);
        assert!(traced.svg.contains("<svg"));

        // Content bounds + Sauvola + Complexity analyzer
        let mut sheet = vec![255_u8; 20 * 20 * 4];
        for y in 4..=12 {
            for x in 5..=14 {
                let i = (y * 20 + x) * 4;
                sheet[i] = 20;
                sheet[i + 1] = 30;
                sheet[i + 2] = 40;
            }
        }
        assert_eq!(
            detect_content_bounds_slice(&sheet, 20, 20, 12),
            Some([5, 4, 10, 9])
        );
        let complexity = analyze_content_complexity_slice(&sheet, 20, 20);
        assert!(complexity[3] > 0.5);
        let mut doc = vec![255_u8; 20 * 20 * 4];
        for y in 8..=9 {
            for x in 3..=16 {
                let i = (y * 20 + x) * 4;
                doc[i] = 20;
                doc[i + 1] = 25;
                doc[i + 2] = 30;
            }
        }
        sauvola_binarize_slice(&mut doc, 20, 20, 4, 200);
        assert_eq!(doc[(8 * 20 + 9) * 4], 0);
        assert_eq!(doc[0], 255);

        let mut black_block = vec![255_u8; 24 * 24 * 4];
        for y in 4..20 {
            for x in 4..20 {
                let i = (y * 24 + x) * 4;
                black_block[i] = 0;
                black_block[i + 1] = 0;
                black_block[i + 2] = 0;
            }
        }
        sauvola_binarize_slice(&mut black_block, 24, 24, 3, 200);
        assert_eq!(black_block[(12 * 24 + 12) * 4], 0);
        assert_eq!(black_block[0], 255);
    }
}
