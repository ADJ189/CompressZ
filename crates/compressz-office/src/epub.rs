use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};

use office2pdf::error::ConvertWarning;
use office2pdf::ir::{
    Block, BorderLineStyle, BorderSide, CellBorder, Color, Document, ImageData, Insets, List,
    ListItem, ListKind, Margins, Metadata, Page, PageSize, ParagraphStyle, Run, StyleSheet, Table,
    TableCell, TableRow, TextStyle,
};
use roxmltree::{Document as XmlDoc, Node};

use crate::odf::{
    detect_image_format, make_flow_page, make_paragraph, make_run, normalize_zip_path,
    read_zip_entries_bounded,
};

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn resolve_relative_zip_path(base_dir: &str, rel: &str) -> Option<String> {
    let no_frag = rel.split('#').next().unwrap_or(rel);
    let clean_rel = no_frag.split('?').next().unwrap_or(no_frag).trim();
    if clean_rel.is_empty() {
        return None;
    }
    if let Some(colon) = clean_rel.find(':') {
        if !clean_rel[..colon].contains('/') {
            return None;
        }
    }
    let decoded = percent_decode_path(clean_rel)?;
    if let Some(abs) = decoded.strip_prefix('/') {
        return normalize_zip_path(abs);
    }
    if base_dir.is_empty() {
        normalize_zip_path(&decoded)
    } else {
        normalize_zip_path(&format!("{base_dir}/{decoded}"))
    }
}

fn collapse_html_ws(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_ws = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !last_ws {
                out.push(' ');
                last_ws = true;
            }
        } else {
            out.push(ch);
            last_ws = false;
        }
    }
    out
}

fn trim_runs_whitespace(runs: &mut Vec<Run>) {
    while let Some(first) = runs.first_mut() {
        let trimmed = first.text.trim_start().to_string();
        if trimmed.is_empty() {
            runs.remove(0);
        } else {
            first.text = trimmed;
            break;
        }
    }
    while let Some(last) = runs.last_mut() {
        let trimmed = last.text.trim_end().to_string();
        if trimmed.is_empty() {
            runs.pop();
        } else {
            last.text = trimmed;
            break;
        }
    }
}

fn dir_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}

fn collect_xhtml_inline(
    node: Node<'_, '_>,
    inherited: &TextStyle,
    preserve_ws: bool,
    out: &mut Vec<Run>,
) {
    for child in node.children() {
        if child.is_text() {
            let txt = child.text().unwrap_or("");
            if !txt.is_empty() {
                let normalized = if preserve_ws {
                    txt.to_string()
                } else {
                    collapse_html_ws(txt)
                };
                if !normalized.is_empty() {
                    out.push(make_run(normalized, inherited.clone()));
                }
            }
            continue;
        }
        if !child.is_element() {
            continue;
        }
        let tag = child.tag_name().name().to_ascii_lowercase();
        if matches!(tag.as_str(), "script" | "style" | "head") {
            continue;
        }
        if tag == "br" {
            out.push(make_run("\n".to_string(), inherited.clone()));
            continue;
        }
        let mut next = inherited.clone();
        let next_preserve = preserve_ws || tag == "pre";
        match tag.as_str() {
            "b" | "strong" => next.bold = Some(true),
            "i" | "em" => next.italic = Some(true),
            "u" => next.underline = Some(true),
            "s" | "del" | "strike" => next.strikethrough = Some(true),
            "code" | "kbd" => next.font_family = Some("monospace".to_string()),
            _ => {}
        }
        collect_xhtml_inline(child, &next, next_preserve, out);
    }
}

fn collect_owned_table_rows<'a>(
    node: Node<'a, 'a>,
    in_thead: bool,
    out: &mut Vec<(Node<'a, 'a>, bool)>,
) {
    for child in node.children().filter(|c| c.is_element()) {
        let tag = child.tag_name().name().to_ascii_lowercase();
        match tag.as_str() {
            "tr" => out.push((child, in_thead)),
            "thead" => collect_owned_table_rows(child, true, out),
            "tbody" | "tfoot" => collect_owned_table_rows(child, false, out),
            _ => {}
        }
    }
}

fn parse_xhtml_table(
    tbl: Node<'_, '_>,
    chapter_dir: &str,
    entries: &HashMap<String, Vec<u8>>,
) -> Table {
    let side = BorderSide {
        width: 0.5,
        color: Color::new(200, 204, 212),
        style: BorderLineStyle::Solid,
        join: Default::default(),
        cap: Default::default(),
    };
    let border = CellBorder {
        top: Some(side.clone()),
        bottom: Some(side.clone()),
        left: Some(side.clone()),
        right: Some(side),
    };
    let mut rows = Vec::new();
    let mut max_cols = 0usize;
    let mut owned_rows = Vec::new();
    collect_owned_table_rows(tbl, false, &mut owned_rows);
    let mut active_rowspans: Vec<usize> = Vec::new();
    let mut header_row_count = 0usize;
    let mut saw_non_header_row = false;

    for (tr, in_thead) in owned_rows {
        let mut cells = Vec::new();
        let mut col_cursor = 0usize;
        let mut all_th = true;
        let mut next_rowspans: Vec<(usize, u32, u32)> = Vec::new();

        for cell_node in tr.children().filter(|c| c.is_element()) {
            let t = cell_node.tag_name().name().to_ascii_lowercase();
            if t != "td" && t != "th" {
                continue;
            }
            if t != "th" {
                all_th = false;
            }
            while active_rowspans.get(col_cursor).copied().unwrap_or(0) > 0 {
                col_cursor += 1;
            }
            let col_span = cell_node
                .attribute("colspan")
                .and_then(|v| v.trim().parse::<u32>().ok())
                .unwrap_or(1)
                .clamp(1, 64);
            let row_span = cell_node
                .attribute("rowspan")
                .and_then(|v| v.trim().parse::<u32>().ok())
                .unwrap_or(1)
                .clamp(1, 256);

            let has_block_descendant = cell_node.children().any(|c| {
                c.is_element()
                    && matches!(
                        c.tag_name().name().to_ascii_lowercase().as_str(),
                        "table" | "p" | "ul" | "ol" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
                    )
            });
            let mut content = Vec::new();
            if has_block_descendant {
                parse_xhtml_blocks(cell_node, chapter_dir, entries, &mut content);
            }
            if content.is_empty() {
                let mut style = TextStyle {
                    font_size: Some(10.0),
                    ..TextStyle::default()
                };
                if t == "th" {
                    style.bold = Some(true);
                }
                let mut runs = Vec::new();
                collect_xhtml_inline(cell_node, &style, false, &mut runs);
                trim_runs_whitespace(&mut runs);
                if runs.is_empty() {
                    runs.push(make_run(String::new(), style));
                }
                content.push(Block::Paragraph(make_paragraph(ParagraphStyle::default(), runs)));
            }
            if row_span > 1 {
                next_rowspans.push((col_cursor, col_span, row_span - 1));
            }
            col_cursor += col_span as usize;
            cells.push(TableCell {
                content,
                col_span,
                row_span,
                border: Some(border.clone()),
                padding: Some(Insets {
                    top: 4.0,
                    right: 6.0,
                    bottom: 4.0,
                    left: 6.0,
                }),
                ..TableCell::default()
            });
        }
        for rem in active_rowspans.iter_mut() {
            if *rem > 0 {
                *rem -= 1;
            }
        }
        for (start_col, span_w, rem_rows) in next_rowspans {
            let needed = start_col + span_w as usize;
            if active_rowspans.len() < needed {
                active_rowspans.resize(needed, 0);
            }
            for slot in active_rowspans.iter_mut().take(needed).skip(start_col) {
                *slot = (*slot).max(rem_rows as usize);
            }
        }
        if !cells.is_empty() {
            max_cols = max_cols.max(col_cursor);
            if !saw_non_header_row && (in_thead || all_th) {
                header_row_count += 1;
            } else {
                saw_non_header_row = true;
            }
            rows.push(TableRow {
                cells,
                height: None,
                minimum_height: None,
                cant_split: false,
            });
        }
    }

    Table {
        rows,
        column_widths: if max_cols > 0 {
            vec![450.0 / (max_cols as f64); max_cols]
        } else {
            vec![]
        },
        header_row_count,
        ..Table::default()
    }
}

fn try_build_xhtml_image(
    img_node: Node<'_, '_>,
    chapter_dir: &str,
    entries: &HashMap<String, Vec<u8>>,
) -> Option<ImageData> {
    let src = img_node.attribute("src")?;
    let path = resolve_relative_zip_path(chapter_dir, src)?;
    let bytes = entries.get(&path)?;
    let format = detect_image_format(&path, bytes)?;
    Some(ImageData {
        data: bytes.clone(),
        rotation_deg: None,
        flip_h: false,
        flip_v: false,
        format,
        width: None,
        height: None,
        crop: None,
        stroke: None,
        stroke_outline: None,
        alignment: None,
        clip_shape: None,
        fill_rect: None,
        shadow: None,
        paragraph_spacing: None,
        paragraph_indent: None,
    })
}

fn emit_paragraph_segments(
    node: Node<'_, '_>,
    inherited: &TextStyle,
    preserve_ws: bool,
    chapter_dir: &str,
    entries: &HashMap<String, Vec<u8>>,
    pending_runs: &mut Vec<Run>,
    blocks: &mut Vec<Block>,
) {
    let flush_pending = |runs: &mut Vec<Run>, out_blocks: &mut Vec<Block>| {
        if !preserve_ws {
            trim_runs_whitespace(runs);
        }
        if runs.iter().any(|r| !r.text.trim().is_empty()) {
            out_blocks.push(Block::Paragraph(make_paragraph(
                ParagraphStyle {
                    space_after: Some(6.0),
                    ..ParagraphStyle::default()
                },
                std::mem::take(runs),
            )));
        } else {
            runs.clear();
        }
    };

    for child in node.children() {
        if child.is_text() {
            let txt = child.text().unwrap_or("");
            if !txt.is_empty() {
                let normalized = if preserve_ws {
                    txt.to_string()
                } else {
                    collapse_html_ws(txt)
                };
                if !normalized.is_empty() {
                    pending_runs.push(make_run(normalized, inherited.clone()));
                }
            }
            continue;
        }
        if !child.is_element() {
            continue;
        }
        let tag = child.tag_name().name().to_ascii_lowercase();
        if matches!(tag.as_str(), "script" | "style" | "head") {
            continue;
        }
        if tag == "img" {
            if let Some(img_data) = try_build_xhtml_image(child, chapter_dir, entries) {
                flush_pending(pending_runs, blocks);
                blocks.push(Block::Image(img_data));
            }
            continue;
        }
        if tag == "br" {
            pending_runs.push(make_run("\n".to_string(), inherited.clone()));
            continue;
        }
        let mut next = inherited.clone();
        let next_preserve = preserve_ws || tag == "pre";
        match tag.as_str() {
            "b" | "strong" => next.bold = Some(true),
            "i" | "em" => next.italic = Some(true),
            "u" => next.underline = Some(true),
            "s" | "del" | "strike" => next.strikethrough = Some(true),
            "code" | "kbd" => next.font_family = Some("monospace".to_string()),
            _ => {}
        }
        emit_paragraph_segments(
            child,
            &next,
            next_preserve,
            chapter_dir,
            entries,
            pending_runs,
            blocks,
        );
    }
}

fn is_xhtml_inline_tag(tag: &str) -> bool {
    matches!(
        tag,
        "span"
            | "b"
            | "strong"
            | "i"
            | "em"
            | "u"
            | "s"
            | "del"
            | "strike"
            | "code"
            | "kbd"
            | "a"
            | "br"
            | "sub"
            | "sup"
            | "small"
            | "mark"
            | "q"
            | "cite"
            | "abbr"
            | "time"
    )
}

fn parse_xhtml_blocks(
    node: Node<'_, '_>,
    chapter_dir: &str,
    entries: &HashMap<String, Vec<u8>>,
    blocks: &mut Vec<Block>,
) {
    let mut pending_inline: Vec<Run> = Vec::new();
    let flush_inline = |runs: &mut Vec<Run>, out: &mut Vec<Block>| {
        trim_runs_whitespace(runs);
        if runs.iter().any(|r| !r.text.trim().is_empty()) {
            out.push(Block::Paragraph(make_paragraph(
                ParagraphStyle {
                    space_after: Some(6.0),
                    ..ParagraphStyle::default()
                },
                std::mem::take(runs),
            )));
        } else {
            runs.clear();
        }
    };

    for child in node.children() {
        if child.is_text() {
            let txt = child.text().unwrap_or("");
            let collapsed = collapse_html_ws(txt);
            if !collapsed.is_empty() && (!pending_inline.is_empty() || !collapsed.trim().is_empty())
            {
                pending_inline.push(make_run(collapsed, TextStyle::default()));
            }
            continue;
        }
        if !child.is_element() {
            continue;
        }
        let tag = child.tag_name().name().to_ascii_lowercase();
        if matches!(tag.as_str(), "script" | "style" | "head") {
            continue;
        }
        if is_xhtml_inline_tag(&tag) {
            emit_paragraph_segments(
                child,
                &TextStyle::default(),
                false,
                chapter_dir,
                entries,
                &mut pending_inline,
                blocks,
            );
            continue;
        }

        flush_inline(&mut pending_inline, blocks);

        match tag.as_str() {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                let lvl = tag[1..].parse::<u8>().unwrap_or(1).clamp(1, 6);
                let style = TextStyle {
                    bold: Some(true),
                    font_size: Some(match lvl {
                        1 => 20.0,
                        2 => 16.0,
                        3 => 13.5,
                        _ => 12.0,
                    }),
                    ..TextStyle::default()
                };
                let mut runs = Vec::new();
                collect_xhtml_inline(child, &style, false, &mut runs);
                trim_runs_whitespace(&mut runs);
                if !runs.is_empty() {
                    blocks.push(Block::Paragraph(make_paragraph(
                        ParagraphStyle {
                            heading_level: Some(lvl),
                            space_before: Some(8.0),
                            space_after: Some(4.0),
                            ..ParagraphStyle::default()
                        },
                        runs,
                    )));
                }
            }
            "p" | "blockquote" | "pre" => {
                let mut style = TextStyle::default();
                let preserve_ws = tag == "pre";
                if tag == "pre" {
                    style.font_family = Some("monospace".to_string());
                    style.font_size = Some(9.5);
                } else if tag == "blockquote" {
                    style.italic = Some(true);
                }
                let mut runs = Vec::new();
                emit_paragraph_segments(
                    child,
                    &style,
                    preserve_ws,
                    chapter_dir,
                    entries,
                    &mut runs,
                    blocks,
                );
                if !preserve_ws {
                    trim_runs_whitespace(&mut runs);
                }
                if runs.iter().any(|r| !r.text.trim().is_empty()) {
                    blocks.push(Block::Paragraph(make_paragraph(
                        ParagraphStyle {
                            space_after: Some(6.0),
                            ..ParagraphStyle::default()
                        },
                        runs,
                    )));
                }
            }
            "ul" | "ol" => {
                let kind = if tag == "ol" {
                    ListKind::Ordered
                } else {
                    ListKind::Unordered
                };
                let mut items = Vec::new();
                for li in child
                    .children()
                    .filter(|c| c.is_element() && c.tag_name().name().eq_ignore_ascii_case("li"))
                {
                    let mut runs = Vec::new();
                    collect_xhtml_inline(li, &TextStyle::default(), false, &mut runs);
                    trim_runs_whitespace(&mut runs);
                    if !runs.is_empty() {
                        items.push(ListItem {
                            content: vec![make_paragraph(ParagraphStyle::default(), runs)],
                            level: 0,
                            start_at: None,
                        });
                    }
                }
                if !items.is_empty() {
                    blocks.push(Block::List(List {
                        kind,
                        items,
                        level_styles: BTreeMap::new(),
                    }));
                }
            }
            "table" => {
                let tbl = parse_xhtml_table(child, chapter_dir, entries);
                if !tbl.rows.is_empty() {
                    blocks.push(Block::Table(tbl));
                }
            }
            "img" => {
                if let Some(img_data) = try_build_xhtml_image(child, chapter_dir, entries) {
                    blocks.push(Block::Image(img_data));
                }
            }
            _ => {
                parse_xhtml_blocks(child, chapter_dir, entries, blocks);
            }
        }
    }

    flush_inline(&mut pending_inline, blocks);
}

fn strip_bare_doctype(raw: &str) -> Cow<'_, str> {
    let lower = raw.to_ascii_lowercase();
    let Some(start) = lower.find("<!doctype") else {
        return Cow::Borrowed(raw);
    };
    let rest = &raw[start + 9..];
    let mut quote: Option<u8> = None;
    for (idx, b) in rest.bytes().enumerate() {
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'[' {
            // Preserve declarations with internal DTD subsets so roxmltree still rejects DTD entities.
            return Cow::Borrowed(raw);
        } else if b == b'>' {
            let mut stripped = String::with_capacity(raw.len());
            stripped.push_str(&raw[..start]);
            stripped.push_str(&rest[idx + 1..]);
            return Cow::Owned(stripped);
        }
    }
    Cow::Borrowed(raw)
}

fn fallback_strip_html_paragraphs(raw: &str) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut out = String::with_capacity(raw.len() / 2);
    let mut in_tag = false;
    for ch in raw.chars() {
        match ch {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    for line in out.lines() {
        let trimmed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !trimmed.is_empty() {
            blocks.push(Block::Paragraph(make_paragraph(
                ParagraphStyle {
                    space_after: Some(6.0),
                    ..ParagraphStyle::default()
                },
                vec![make_run(trimmed, TextStyle::default())],
            )));
        }
    }
    blocks
}

#[allow(dead_code)]
pub fn convert_epub_to_pdf(bytes: &[u8]) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    convert_epub_to_pdf_with_fonts(bytes, &[])
}

pub fn convert_epub_to_pdf_with_fonts(
    bytes: &[u8],
    font_bytes: &[Vec<u8>],
) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
    let entries = read_zip_entries_bounded(bytes)?;
    let container_bytes = entries
        .get("META-INF/container.xml")
        .ok_or_else(|| "Invalid EPUB: missing META-INF/container.xml".to_string())?;
    let container_xml = std::str::from_utf8(container_bytes)
        .map_err(|_| "EPUB container.xml is not valid UTF-8".to_string())?;
    let container_doc = XmlDoc::parse(container_xml)
        .map_err(|e| format!("Invalid EPUB container.xml: {e}"))?;

    let opf_path = container_doc
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "rootfile")
        .and_then(|n| n.attribute("full-path"))
        .and_then(normalize_zip_path)
        .ok_or_else(|| "Invalid EPUB: missing rootfile full-path".to_string())?;

    let opf_bytes = entries
        .get(&opf_path)
        .ok_or_else(|| format!("Invalid EPUB: missing OPF manifest at {opf_path}"))?;
    let opf_xml = std::str::from_utf8(opf_bytes)
        .map_err(|_| "EPUB OPF file is not valid UTF-8".to_string())?;
    let opf_doc = XmlDoc::parse(opf_xml).map_err(|e| format!("Invalid EPUB OPF: {e}"))?;

    let mut metadata = Metadata::default();
    let mut manifest: HashMap<String, Option<String>> = HashMap::new();
    let mut spine_ids: Vec<String> = Vec::new();
    let opf_dir = dir_of(&opf_path);

    for node in opf_doc.descendants().filter(|n| n.is_element()) {
        match node.tag_name().name() {
            "title" if metadata.title.is_none() => {
                metadata.title = node.text().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            }
            "creator" if metadata.author.is_none() => {
                metadata.author = node.text().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            }
            "item" => {
                if let (Some(id), Some(href)) = (node.attribute("id"), node.attribute("href")) {
                    manifest.insert(id.to_string(), resolve_relative_zip_path(opf_dir, href));
                }
            }
            "itemref" => {
                if node
                    .attribute("linear")
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("no"))
                {
                    continue;
                }
                if let Some(idref) = node.attribute("idref") {
                    spine_ids.push(idref.to_string());
                }
            }
            _ => {}
        }
    }

    let mut pages: Vec<Page> = Vec::new();
    let mut warnings: Vec<ConvertWarning> = Vec::new();
    let mut missing_spine_entries: Vec<String> = Vec::new();

    for idref in spine_ids {
        let Some(Some(chapter_path)) = manifest.get(&idref) else {
            missing_spine_entries.push(idref);
            continue;
        };
        let Some(chapter_bytes) = entries.get(chapter_path) else {
            missing_spine_entries.push(chapter_path.clone());
            continue;
        };
        let chapter_str = String::from_utf8_lossy(chapter_bytes);
        let chapter_for_xml = strip_bare_doctype(&chapter_str);
        let chapter_dir = dir_of(chapter_path);
        let mut blocks = Vec::new();

        if let Ok(xhtml) = XmlDoc::parse(&chapter_for_xml) {
            let root = xhtml
                .descendants()
                .find(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("body"))
                .unwrap_or_else(|| xhtml.root_element());
            parse_xhtml_blocks(root, chapter_dir, &entries, &mut blocks);
        } else {
            warnings.push(ConvertWarning::FallbackUsed {
                format: "EPUB".to_string(),
                from: format!("XHTML ({chapter_path})"),
                to: "plain-text paragraph extraction".to_string(),
            });
            blocks = fallback_strip_html_paragraphs(&chapter_str);
        }

        if !blocks.is_empty() {
            pages.push(make_flow_page(PageSize::default(), Margins::default(), blocks));
        }
    }

    if pages.is_empty() {
        return Err("No readable chapters found inside EPUB spine".to_string());
    }

    if !missing_spine_entries.is_empty() {
        warnings.push(ConvertWarning::ParseSkipped {
            format: "EPUB".to_string(),
            reason: format!(
                "Skipped {} unresolved spine chapter(s): {}",
                missing_spine_entries.len(),
                missing_spine_entries.join(", ")
            ),
        });
    }

    let doc = Document {
        metadata,
        pages,
        styles: StyleSheet::default(),
    };
    let pdf = crate::render_document_with_fonts(&doc, font_bytes)?;
    Ok((pdf, warnings))
}
