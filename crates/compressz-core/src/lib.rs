pub mod diff_text;
pub mod exif_strip;
pub mod gf_rs;
pub mod hash;
pub mod magic_sniff;
pub mod pdf_inspect;
pub mod pdf_salvage;
pub mod svg_opt;
pub mod tar_core;

compressz_ffi::export_cz_allocator!();

#[cfg(test)]
mod tests {
    use crate::diff_text::diff_lines_slice;
    use crate::exif_strip::{
        strip_container_metadata_slice, strip_container_metadata_slice_opts, SEG_APP1_EXIF,
        SEG_APP1_XMP, SEG_APP2_MPF, SEG_JPEG_TRAILING, SEG_PNG_TEXT, SEG_WEBP_EXIF,
    };
    use crate::gf_rs::{gf16_mul_add_slice, gf8_mul_add_slice};
    use crate::hash::{crc32_slice, md5_slice};
    use crate::magic_sniff::{
        detect_magic_category_code, MAGIC_ARCHIVE, MAGIC_IMAGE, MAGIC_ODT, MAGIC_PDF, MAGIC_VAULT,
    };
    use crate::pdf_inspect::inspect_pdf_summary_slice;
    use crate::pdf_salvage::salvage_pdf_objects_slice;
    use crate::svg_opt::compact_sanitized_svg;
    use crate::tar_core::{scan_tar_entries_slice, TAR_ERR_CHECKSUM};

    #[test]
    fn test_crc32_and_md5_vectors() {
        assert_eq!(crc32_slice(b"123456789"), 0xcbf4_3926);
        assert_eq!(
            md5_slice(b"abc"),
            [
                0x90, 0x01, 0x50, 0x98, 0x3c, 0xd2, 0x4f, 0xb0, 0xd6, 0x96, 0x3f, 0x7d, 0x28, 0xe1,
                0x7f, 0x72
            ]
        );
    }

    #[test]
    fn test_gf8_and_gf16_identity_xor() {
        let src = [0x12_u8, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0xaa, 0x55];
        let mut d8 = vec![0_u8; src.len()];
        gf8_mul_add_slice(&mut d8, &src, 1);
        assert_eq!(d8, src);
        gf8_mul_add_slice(&mut d8, &src, 7);
        gf8_mul_add_slice(&mut d8, &src, 7);
        assert_eq!(d8, src);

        let mut d16 = vec![0_u8; src.len()];
        gf16_mul_add_slice(&mut d16, &src, 1);
        assert_eq!(d16, src);
        gf16_mul_add_slice(&mut d16, &src, 0x0123);
        gf16_mul_add_slice(&mut d16, &src, 0x0123);
        assert_eq!(d16, src);
    }

    #[test]
    fn test_pdf_salvage_skips_streams() {
        let pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n3 0 obj\n<< /Length 22 >>\nstream\n99 0 obj\nfake\nendobj\nendstream\nendobj\n%%EOF";
        let res = salvage_pdf_objects_slice(pdf, 200_000);
        assert!(res.has_header);
        assert!(res.has_eof);
        assert_eq!(res.root_object, Some(1));
        assert_eq!(res.objects.len(), 2);
        assert_eq!(res.objects[0].0, 1);
        assert_eq!(res.objects[1].0, 3);
    }

    #[test]
    fn test_svg_opt_compacts_paths_and_preserves_cdata() {
        let input = r#"<svg width="100" height="100"><!-- c --><g>  </g><path d="M 10.0001 20.3004 L 30.2501 40.0000" fill="url(#p_1.2345)"/><text><![CDATA[<g></g>]]></text></svg>"#;
        let out = compact_sanitized_svg(input);
        assert!(!out.contains("<!--"));
        assert!(!out.contains("<g>  </g>"));
        assert!(out.contains(r#"d="M10 20.3L30.25 40""#));
        assert!(out.contains("url(#p_1.2345)"));
        assert!(out.contains("<![CDATA[<g></g>]]>"));
    }

    #[test]
    fn test_svg_opt_preserves_utf8_tags_and_tspan_spaces() {
        let input = r#"<svg><é attr="1"/><text><tspan>Hello</tspan> <tspan>World</tspan></text></svg>"#;
        let out = compact_sanitized_svg(input);
        assert!(out.contains(r#"<é attr="1"/>"#));
        assert!(out.contains("<tspan>Hello</tspan> <tspan>World</tspan>"));

        let cdata_input = r#"<svg><text><tspan><![CDATA[Hello]]></tspan> <tspan>World</tspan></text></svg>"#;
        let cdata_out = compact_sanitized_svg(cdata_input);
        assert!(cdata_out.contains("<tspan><![CDATA[Hello]]></tspan> <tspan>World</tspan>"));

        let cdata_before_tspan = r#"<svg><text><![CDATA[Hello]]> <tspan>World</tspan></text></svg>"#;
        let cdata_before_out = compact_sanitized_svg(cdata_before_tspan);
        assert!(cdata_before_out.contains("<![CDATA[Hello]]> <tspan>World</tspan>"));
    }

    #[test]
    fn test_pdf_inspect_summary() {
        let sample = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Page /Resources << /Font <<>> /XObject << /Im1 3 0 R >> >> >>\nendobj\n3 0 obj\n<< /Subtype /Image >>\nstream\nabcdef\nendstream\nendobj\n%%EOF";
        let sum = inspect_pdf_summary_slice(sample);
        assert_eq!(sum.major, 1);
        assert_eq!(sum.minor, 7);
        assert_eq!(sum.encrypted, 0);
        assert_eq!(sum.est_pages, 1);
        assert_eq!(sum.image_xobjects, 1);
        assert_eq!(sum.has_fonts, 1);
    }

    #[test]
    fn test_diff_lines_lcs() {
        let ops = diff_lines_slice(b"alpha\nbeta\ngamma", b"alpha\nBETA\ngamma\ndelta");
        let equal_count = ops.iter().filter(|o| o.op == 0).count();
        let del_count = ops.iter().filter(|o| o.op == 1).count();
        let add_count = ops.iter().filter(|o| o.op == 2).count();
        assert_eq!(equal_count, 2);
        assert_eq!(del_count, 1);
        assert_eq!(add_count, 2);
    }

    #[test]
    fn test_magic_sniff_signatures() {
        assert_eq!(detect_magic_category_code(b"%PDF-1.7"), MAGIC_PDF);
        assert_eq!(detect_magic_category_code(b"CZ26\x00\x00"), MAGIC_VAULT);
        assert_eq!(detect_magic_category_code(b"PAR2\0PKT"), MAGIC_ARCHIVE);
        assert_eq!(
            detect_magic_category_code(b"\x89PNG\r\n\x1a\n"),
            MAGIC_IMAGE
        );
        let mut odt = vec![0x50, 0x4b, 0x03, 0x04];
        odt.extend_from_slice(&[0u8; 26]);
        odt.extend_from_slice(b"mimetypeapplication/vnd.oasis.opendocument.text");
        assert_eq!(detect_magic_category_code(&odt), MAGIC_ODT);
    }

    #[test]
    fn test_exif_strip_containers() {
        // Minimal JPEG: SOI + APP1(Exif) + SOS + EOI
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08];
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&[0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
        let jres = strip_container_metadata_slice(&jpeg, false).unwrap();
        assert_eq!(jres.stripped_mask & SEG_APP1_EXIF, SEG_APP1_EXIF);
        assert_eq!(jres.bytes, vec![0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

        // JPEG Extended-XMP APP1 must also be stripped cleanly
        let mut ext_xmp_jpeg = vec![0xff, 0xd8, 0xff, 0xe1];
        let ext_payload = b"http://ns.adobe.com/xmp/extension/\0GUID123";
        let ext_len = (2 + ext_payload.len()) as u16;
        ext_xmp_jpeg.extend_from_slice(&ext_len.to_be_bytes());
        ext_xmp_jpeg.extend_from_slice(ext_payload);
        ext_xmp_jpeg.extend_from_slice(&[0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
        let ext_res = strip_container_metadata_slice(&ext_xmp_jpeg, false).unwrap();
        assert_eq!(ext_res.stripped_mask & SEG_APP1_XMP, SEG_APP1_XMP);
        assert_eq!(ext_res.bytes, vec![0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

        // Minimal PNG: sig + tEXt + IEND
        let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&2u32.to_be_bytes());
        png.extend_from_slice(b"tEXt");
        png.extend_from_slice(b"a\0");
        png.extend_from_slice(&[0, 0, 0, 0]); // dummy crc
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&[0xae, 0x42, 0x60, 0x82]);
        let pres = strip_container_metadata_slice(&png, false).unwrap();
        assert_eq!(pres.stripped_mask & SEG_PNG_TEXT, SEG_PNG_TEXT);
        assert_eq!(pres.bytes.len(), 8 + 12);

        // Minimal WebP: RIFF + WEBP + EXIF + VP8 (4 bytes)
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&28u32.to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        webp.extend_from_slice(b"EXIF");
        webp.extend_from_slice(&4u32.to_le_bytes());
        webp.extend_from_slice(b"Exif");
        webp.extend_from_slice(b"VP8 ");
        webp.extend_from_slice(&4u32.to_le_bytes());
        webp.extend_from_slice(&[1, 2, 3, 4]);
        let wres = strip_container_metadata_slice(&webp, false).unwrap();
        assert_eq!(wres.stripped_mask & SEG_WEBP_EXIF, SEG_WEBP_EXIF);
        assert_eq!(&wres.bytes[0..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes([wres.bytes[4], wres.bytes[5], wres.bytes[6], wres.bytes[7]]),
            16
        );
    }

    #[test]
    fn test_tar_core_validates_and_rejects_bad_checksum() {
        let mut tar = vec![0u8; 2048];
        tar[0..8].copy_from_slice(b"note.txt");
        tar[124..136].copy_from_slice(b"00000000003\0");
        tar[156] = b'0';
        tar[257..263].copy_from_slice(b"ustar\0");
        for b in &mut tar[148..156] {
            *b = b' ';
        }
        let sum: u32 = tar[0..512].iter().map(|&b| u32::from(b)).sum();
        let chk = format!("{sum:06o}\0 ");
        tar[148..156].copy_from_slice(chk.as_bytes());
        tar[512..515].copy_from_slice(b"hi!");

        let recs = scan_tar_entries_slice(&tar, 100, 1024 * 1024).unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].data_off, 512);
        assert_eq!(recs[0].data_len, 3);

        // Corrupt checksum
        tar[148] = b'9';
        assert_eq!(
            scan_tar_entries_slice(&tar, 100, 1024 * 1024),
            Err(TAR_ERR_CHECKSUM)
        );
    }

    #[test]
    fn test_exif_strip_drops_mpf_and_trailing_gps_and_preserves_orientation() {
        // Build APP1 EXIF with Orientation=6 + fake GPS tag
        let mut tiff = vec![0u8; 26];
        tiff[0..2].copy_from_slice(b"II");
        tiff[2..4].copy_from_slice(&42u16.to_le_bytes());
        tiff[4..8].copy_from_slice(&8u32.to_le_bytes());
        tiff[8..10].copy_from_slice(&1u16.to_le_bytes());
        // Orientation tag 0x0112, SHORT=3, count=1, val=6
        tiff[10..12].copy_from_slice(&0x0112u16.to_le_bytes());
        tiff[12..14].copy_from_slice(&3u16.to_le_bytes());
        tiff[14..18].copy_from_slice(&1u32.to_le_bytes());
        tiff[18..20].copy_from_slice(&6u16.to_le_bytes());
        let app1_len = (2 + 6 + tiff.len()) as u16;
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1];
        jpeg.extend_from_slice(&app1_len.to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        // APP2 MPF segment
        let mpf = b"MPF\0fake";
        let mpf_len = (2 + mpf.len()) as u16;
        jpeg.extend_from_slice(&[0xff, 0xe2]);
        jpeg.extend_from_slice(&mpf_len.to_be_bytes());
        jpeg.extend_from_slice(mpf);
        // Primary scan with byte-stuffed 0xFF 0x00 and RST0 0xFF 0xD0
        let scan = [
            0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0xff, 0x00, 0x22,
            0xff, 0xd0, 0x33, 0xff, 0xd9,
        ];
        jpeg.extend_from_slice(&scan);
        // Trailing appended JPEG containing secret GPS marker
        jpeg.extend_from_slice(&[0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]);
        jpeg.extend_from_slice(b"Exif\0\0GPS_TRAIL!");
        jpeg.extend_from_slice(&[0xff, 0xd9]);

        let res = strip_container_metadata_slice(&jpeg, false).unwrap();
        assert_ne!(res.stripped_mask & SEG_APP1_EXIF, 0);
        assert_ne!(res.stripped_mask & SEG_APP2_MPF, 0);
        assert_ne!(res.stripped_mask & SEG_JPEG_TRAILING, 0);
        assert!(!res.bytes.windows(10).any(|w| w == b"GPS_TRAIL!"));
        assert!(!res.bytes.windows(4).any(|w| w == b"MPF\0"));
        // Minimal 36-byte orientation-only APP1 preserved between SOI and SOS
        assert_eq!(res.bytes.len(), 2 + 36 + scan.len());
        assert_eq!(&res.bytes[2 + 36..], &scan);
        assert_eq!(u16::from_le_bytes([res.bytes[2 + 28], res.bytes[2 + 29]]), 6);

        // Opt-out drops Orientation too
        let res_drop = strip_container_metadata_slice_opts(&jpeg, false, false).unwrap();
        assert_eq!(res_drop.bytes.len(), 2 + scan.len());
        assert_eq!(&res_drop.bytes[2..], &scan);
    }
}
