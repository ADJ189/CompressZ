pub mod diff_text;
pub mod gf_rs;
pub mod hash;
pub mod pdf_inspect;
pub mod pdf_salvage;
pub mod svg_opt;

compressz_ffi::export_cz_allocator!();

#[cfg(test)]
mod tests {
    use crate::diff_text::diff_lines_slice;
    use crate::gf_rs::{gf16_mul_add_slice, gf8_mul_add_slice};
    use crate::hash::{crc32_slice, md5_slice};
    use crate::pdf_inspect::inspect_pdf_summary_slice;
    use crate::pdf_salvage::salvage_pdf_objects_slice;
    use crate::svg_opt::compact_sanitized_svg;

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
}
