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

fn resolve_relative_zip_path(base_dir: &str, rel: &str) -> Option<String> {
    let clean_rel = rel.split('#').next().unwrap_or(rel).trim();
    if clean_rel.is_empty() || clean_rel.starts_with("http://") || clean_rel.starts_with("https://") {
        return None;
    }
    if let Some(abs) = clean_rel.strip_prefix('/') {
        return normalize_zip_path(abs);
    }
    if base_dir.is_empty() {
        normalize_zip_path(clean_rel)
    } else {
        normalize_zip_path(&format!("{base_dir}/{clean_rel}"))
    }
}

fn dir_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}

fn collect_xhtml_inline(node: Node<'_, '_>, inherited: &TextStyle, out: &mut Vec<Run>) {
    for child in node.children() {
        if child.is_text() {
            let txt = child.text().unwrap_or("");
            if !txt.is_empty() {
                out.push(make_run(txt.to_string(), inherited.clone()));
            }
            continue;
        }
        if !child.is_element() {
            continue;
        }
        let tag = child.tag_name().name().to_ascii_lowercase();
        if tag == "br" {
            out.push(make_run("\n".to_string(), inherited.clone()));
            continue;
        }
        let mut next = inherited.clone();
        match tag.as_str() {
            "b" | "strong" => next.bold = Some(true),
            "i" | "em" => next.italic = Some(true),
            "u" => next.underline = Some(true),
            "s" | "del" | "strike" => next.strikethrough = Some(true),
            "code" | "kbd" => next.font_family = Some("monospace".to_string()),
            _ => {}
        }
        collect_xhtml_inline(child, &next, out);
    }
}

fn parse_xhtml_table(tbl: Node<'_, '_>) -> Table {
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

    for tr in tbl.descendants().filter(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("tr")) {
        let mut cells = Vec::new();
        for cell_node in tr.children().filter(|c| c.is_element()) {
            let t = cell_node.tag_name().name().to_ascii_lowercase();
            if t != "td" && t != "th" {
                continue;
            }
            let mut style = TextStyle {
                font_size: Some(10.0),
                ..TextStyle::default()
            };
            if t == "th" {
                style.bold = Some(true);
            }
            let mut runs = Vec::new();
            collect_xhtml_inline(cell_node, &style, &mut runs);
            if runs.is_empty() {
                runs.push(make_run(String::new(), style));
            }
            cells.push(TableCell {
                content: vec![Block::Paragraph(make_paragraph(ParagraphStyle::default(), runs))],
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
        if !cells.is_empty() {
            max_cols = max_cols.max(cells.len());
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
        header_row_count: 1,
        ..Table::default()
    }
}

fn parse_xhtml_blocks(
    node: Node<'_, '_>,
    chapter_dir: &str,
    entries: &HashMap<String, Vec<u8>>,
    blocks: &mut Vec<Block>,
) {
    for child in node.children().filter(|c| c.is_element()) {
        let tag = child.tag_name().name().to_ascii_lowercase();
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
                collect_xhtml_inline(child, &style, &mut runs);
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
                if tag == "pre" {
                    style.font_family = Some("monospace".to_string());
                    style.font_size = Some(9.5);
                }
                let mut runs = Vec::new();
                collect_xhtml_inline(child, &style, &mut runs);
                if runs.iter().any(|r| !r.text.trim().is_empty()) {
                    blocks.push(Block::Paragraph(make_paragraph(
                        ParagraphStyle {
                            space_after: Some(6.0),
                            ..ParagraphStyle::default()
                        },
                        runs,
                    )));
                }
                for img in child
                    .descendants()
                    .filter(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("img"))
                {
                    if let Some((path, bytes, fmt)) = img
                        .attribute("src")
                        .and_then(|src| resolve_relative_zip_path(chapter_dir, src))
                        .and_then(|path| {
                            let bytes = entries.get(&path)?;
                            let fmt = detect_image_format(&path, bytes)?;
                            Some((path, bytes, fmt))
                        })
                    {
                        let _ = path;
                        blocks.push(Block::Image(ImageData {
                            data: bytes.clone(),
                            rotation_deg: None,
                            flip_h: false,
                            flip_v: false,
                            format: fmt,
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
                        }));
                    }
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
                    collect_xhtml_inline(li, &TextStyle::default(), &mut runs);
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
                let tbl = parse_xhtml_table(child);
                if !tbl.rows.is_empty() {
                    blocks.push(Block::Table(tbl));
                }
            }
            "img" => {
                if let Some((bytes, fmt)) = child
                    .attribute("src")
                    .and_then(|src| resolve_relative_zip_path(chapter_dir, src))
                    .and_then(|path| {
                        let bytes = entries.get(&path)?;
                        let fmt = detect_image_format(&path, bytes)?;
                        Some((bytes, fmt))
                    })
                {
                    blocks.push(Block::Image(ImageData {
                        data: bytes.clone(),
                        rotation_deg: None,
                        flip_h: false,
                        flip_v: false,
                        format: fmt,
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
                    }));
                }
            }
            "div" | "section" | "article" | "main" | "body" | "header" | "footer" => {
                parse_xhtml_blocks(child, chapter_dir, entries, blocks);
            }
            _ => {}
        }
    }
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

pub fn convert_epub_to_pdf(bytes: &[u8]) -> Result<(Vec<u8>, Vec<ConvertWarning>), String> {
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
    let mut manifest: HashMap<String, String> = HashMap::new();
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
                    if let Some(resolved) = resolve_relative_zip_path(opf_dir, href) {
                        manifest.insert(id.to_string(), resolved);
                    }
                }
            }
            "itemref" => {
                if let Some(idref) = node.attribute("idref") {
                    spine_ids.push(idref.to_string());
                }
            }
            _ => {}
        }
    }

    let mut pages: Vec<Page> = Vec::new();
    let mut warnings: Vec<ConvertWarning> = Vec::new();

    for idref in spine_ids {
        let Some(chapter_path) = manifest.get(&idref) else {
            continue;
        };
        let Some(chapter_bytes) = entries.get(chapter_path) else {
            continue;
        };
        let chapter_str = String::from_utf8_lossy(chapter_bytes);
        let chapter_dir = dir_of(chapter_path);
        let mut blocks = Vec::new();

        if let Ok(xhtml) = XmlDoc::parse(&chapter_str) {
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

    let doc = Document {
        metadata,
        pages,
        styles: StyleSheet::default(),
    };
    let pdf = office2pdf::render_document(&doc).map_err(|e| format!("Typst PDF render error: {e}"))?;
    Ok((pdf, warnings))
}
